/**
 * Ask Claude — LIVE test (real Claude API, costs well under $0.01 a run). It never posts anywhere
 * and touches no app data: it only checks that streaming and tool calls work with the real model.
 * Skipped unless ASSISTANT_LIVE=1 and ANTHROPIC_API_KEY are set:
 *   set ASSISTANT_LIVE=1 && npx vitest run tests/assistant/assistant.live.test.js
 */
const { streamAnthropicChat } = require('../../server/services/ai/adapters');

const live = process.env.ASSISTANT_LIVE === '1' && Boolean(process.env.ANTHROPIC_API_KEY);
const model = process.env.ASSISTANT_LIVE_MODEL || 'claude-sonnet-5-5';

describe.skipIf(!live)(`Ask Claude (LIVE ${model}, read-only)`, () => {
  it('streams text and asks for a tool, then answers from the tool result', async () => {
    const tools = [{
      name: 'get_channel_status',
      description: 'Lists connected social channels and their status.',
      input_schema: { type: 'object', properties: {}, additionalProperties: false }
    }];
    const messages = [{ role: 'user', content: 'Are my social channels healthy? Check with the tool.' }];
    const first = await streamAnthropicChat({
      apiKey: process.env.ANTHROPIC_API_KEY, model, effort: 'low', systemPrompt: 'You are a helpful assistant inside a social media app.', messages, tools
    });
    const toolUse = first.content.find((b) => b.type === 'tool_use');
    expect(first.stop_reason).toBe('tool_use');
    expect(toolUse.name).toBe('get_channel_status');

    messages.push({ role: 'assistant', content: first.content });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: JSON.stringify({ channels: [{ name: 'SnehaHarmony', platform: 'youtube', status: 'active', tokenExpired: true }] }) }]
    });
    let streamed = '';
    const second = await streamAnthropicChat({
      apiKey: process.env.ANTHROPIC_API_KEY, model, effort: 'low', systemPrompt: 'You are a helpful assistant inside a social media app.', messages, tools,
      onText: (t) => { streamed += t; }
    });
    expect(second.stop_reason).toBe('end_turn');
    expect(streamed.length).toBeGreaterThan(0);
    expect(streamed.toLowerCase()).toMatch(/expire|reconnect|token/);
  }, 120000);
});
