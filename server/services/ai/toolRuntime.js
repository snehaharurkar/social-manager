const TOOL_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function normalizeToolDefinitions(tools = []) {
  if (!Array.isArray(tools)) return [];
  const normalized = [];
  const seen = new Set();

  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || raw.function?.name || '').trim();
    if (!TOOL_NAME_REGEX.test(name)) {
      throw new Error(`Invalid tool name "${name}". Tool names must match ^[a-zA-Z0-9_-]{1,64}$.`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate tool definition: "${name}".`);
    }
    seen.add(name);

    const description = String(raw.description || raw.function?.description || '').trim();
    const parameters = raw.parameters || raw.inputSchema || raw.input_schema || raw.function?.parameters || {
      type: 'object',
      properties: {}
    };

    normalized.push({ name, description, parameters });
  }
  return normalized;
}

function validateJsonSchemaValue(value, schema = {}, path = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  const expectedType = schema.type;
  if (expectedType) {
    if (expectedType === 'string') {
      if (typeof value !== 'string') errors.push(`${path}: expected string`);
    } else if (expectedType === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected finite number`);
    } else if (expectedType === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) errors.push(`${path}: expected integer`);
    } else if (expectedType === 'boolean') {
      if (typeof value !== 'boolean') errors.push(`${path}: expected boolean`);
    } else if (expectedType === 'array') {
      if (!Array.isArray(value)) errors.push(`${path}: expected array`);
    } else if (expectedType === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) errors.push(`${path}: expected object`);
    }
  }

  if (errors.length > 0) return errors;

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value "${value}" not in enum [${schema.enum.join(', ')}]`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, idx) => {
      errors.push(...validateJsonSchemaValue(item, schema.items, `${path}[${idx}]`));
    });
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];

    for (const reqKey of required) {
      if (value[reqKey] === undefined || value[reqKey] === null) {
        errors.push(`${path}.${reqKey}: missing required field`);
      }
    }

    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          errors.push(`${path}.${k}: additional property not allowed`);
        }
      }
    }

    for (const [k, propSchema] of Object.entries(props)) {
      if (value[k] !== undefined && value[k] !== null) {
        errors.push(...validateJsonSchemaValue(value[k], propSchema, `${path}.${k}`));
      }
    }
  }

  return errors;
}

function validateToolCall(toolCall, normalizedTools = []) {
  if (!toolCall || !toolCall.name) {
    return { valid: false, errors: ['Missing tool name'], parsedArgs: null, toolDef: null };
  }

  const toolDef = normalizedTools.find((t) => t.name === toolCall.name);
  if (!toolDef) {
    return {
      valid: false,
      errors: [`Tool "${toolCall.name}" is not declared in allowed tool definitions.`],
      parsedArgs: null,
      toolDef: null
    };
  }

  if (toolCall.parseError) {
    return { valid: false, errors: [toolCall.parseError], parsedArgs: null, toolDef };
  }

  const args = toolCall.arguments && typeof toolCall.arguments === 'object' && !Array.isArray(toolCall.arguments)
    ? toolCall.arguments
    : {};

  const schemaErrors = validateJsonSchemaValue(args, toolDef.parameters || { type: 'object' }, '$');
  if (schemaErrors.length > 0) {
    return { valid: false, errors: schemaErrors, parsedArgs: null, toolDef };
  }

  return { valid: true, errors: [], parsedArgs: args, toolDef };
}

/**
 * Multi-turn structured tool-calling coordinator.
 * Never executes arbitrary functions or DB queries directly; delegates ONLY declared
 * validated calls to an injected `toolExecutor` (future Tool Gateway).
 */
async function executeToolCallingLoop({
  invokeTurnFn,
  initialMessages = [],
  tools = [],
  toolExecutor = null,
  maxRounds = 5,
  maxValidationErrors = 2,
  signal = null
}) {
  const normalizedTools = normalizeToolDefinitions(tools);
  const workingMessages = [...initialMessages];
  const executedCalls = [];
  const errors = [];
  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    attempts: 0
  };

  let validationErrorCount = 0;
  let lastTurn = null;

  for (let round = 1; round <= Math.max(1, maxRounds); round += 1) {
    if (signal?.aborted) {
      return {
        status: 'aborted',
        turnResult: lastTurn,
        executedCalls,
        pendingToolCalls: [],
        errors: [...errors, 'Request cancelled before tool round execution'],
        totals,
        rounds: round - 1
      };
    }

    const turnResult = await invokeTurnFn(workingMessages, normalizedTools, round);
    lastTurn = turnResult;

    totals.inputTokens += Number(turnResult.usage?.inputTokens || 0);
    totals.outputTokens += Number(turnResult.usage?.outputTokens || 0);
    totals.totalTokens += Number(turnResult.usage?.totalTokens || 0);
    totals.estimatedCostUsd = Number((totals.estimatedCostUsd + Number(turnResult.usage?.estimatedCostUsd || 0)).toFixed(6));
    totals.attempts += Number(turnResult.metadata?.attempts || 1);

    const modelCalls = Array.isArray(turnResult.toolCalls) ? turnResult.toolCalls : [];
    if (modelCalls.length === 0) {
      return {
        status: 'ok',
        turnResult,
        executedCalls,
        pendingToolCalls: [],
        errors,
        totals,
        rounds: round
      };
    }

    // Validate all emitted tool calls against declared JSON schemas
    const validatedBatch = modelCalls.map((tc) => ({
      raw: tc,
      validation: validateToolCall(tc, normalizedTools)
    }));

    if (typeof toolExecutor !== 'function') {
      const invalidCalls = validatedBatch.filter((b) => !b.validation.valid);
      if (invalidCalls.length > 0) {
        errors.push(...invalidCalls.flatMap((c) => c.validation.errors));
      }
      return {
        status: invalidCalls.length > 0 ? 'invalid_tool_call' : 'tool_calls',
        turnResult,
        executedCalls,
        pendingToolCalls: validatedBatch.map((b) => ({
          id: b.raw.id,
          name: b.raw.name,
          arguments: b.validation.parsedArgs ?? b.raw.arguments,
          valid: b.validation.valid,
          validationErrors: b.validation.errors
        })),
        errors,
        totals,
        rounds: round
      };
    }

    workingMessages.push({
      role: 'assistant',
      content: turnResult.text || '',
      toolCalls: modelCalls
    });

    for (const item of validatedBatch) {
      if (signal?.aborted) {
        return {
          status: 'aborted',
          turnResult,
          executedCalls,
          pendingToolCalls: [],
          errors: [...errors, 'Request cancelled during tool execution'],
          totals,
          rounds: round
        };
      }

      const tc = item.raw;
      if (!item.validation.valid) {
        validationErrorCount += 1;
        const errPayload = {
          ok: false,
          error: 'INVALID_TOOL_ARGUMENTS',
          details: item.validation.errors
        };
        errors.push(`Tool "${tc.name}": ${item.validation.errors.join('; ')}`);
        executedCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
          status: 'validation_error',
          error: errPayload.details.join('; '),
          output: errPayload,
          round
        });
        workingMessages.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: JSON.stringify(errPayload)
        });
        continue;
      }

      let toolOutput;
      let execStatus = 'ok';
      let execError = null;
      try {
        toolOutput = await toolExecutor(
          { id: tc.id, name: tc.name, arguments: item.validation.parsedArgs, round },
          { signal }
        );
      } catch (err) {
        execStatus = 'execution_error';
        execError = err.message || 'Tool execution failed';
        toolOutput = { ok: false, error: execError };
        errors.push(`Tool "${tc.name}" failed: ${execError}`);
      }

      executedCalls.push({
        id: tc.id,
        name: tc.name,
        arguments: item.validation.parsedArgs,
        status: execStatus,
        error: execError,
        output: toolOutput,
        round
      });

      workingMessages.push({
        role: 'tool',
        toolCallId: tc.id,
        toolName: tc.name,
        content: typeof toolOutput === 'string' ? toolOutput : JSON.stringify(toolOutput ?? { ok: true })
      });
    }

    if (validationErrorCount > maxValidationErrors) {
      return {
        status: 'invalid_tool_call',
        turnResult,
        executedCalls,
        pendingToolCalls: [],
        errors,
        totals,
        rounds: round
      };
    }
  }

  return {
    status: 'max_rounds_exceeded',
    turnResult: lastTurn,
    executedCalls,
    pendingToolCalls: [],
    errors: [...errors, `Tool loop exceeded maxRounds (${maxRounds})`],
    totals,
    rounds: maxRounds
  };
}

module.exports = {
  normalizeToolDefinitions,
  validateJsonSchemaValue,
  validateToolCall,
  executeToolCallingLoop
};
