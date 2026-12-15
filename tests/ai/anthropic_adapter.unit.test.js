import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { invokeProviderAdapter } = require('../../server/services/ai/adapters.js');

function fakeFetch(captured) {
  return async (url, init) => {
    captured.url = url;
    captured.headers = Object.fromEntries(new Headers(init.headers).entries());
    captured.body = JSON.parse(init.body);
    return new Response(
      JSON.stringify({
        content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Hello from Claude' }],
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: 'end_turn'
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };
}

async function call(model, captured) {
  return invokeProviderAdapter({
    provider: 'anthropic',
    model,
    apiKey: 'sk-ant-test',
    baseUrl: 'https://api.anthropic.com/v1',
    systemPrompt: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.2,
    maxTokens: 700,
    fetchImpl: fakeFetch(captured)
  });
}

describe('Anthropic adapter request shape (mocked HTTP, no live API call)', () => {
  it('omits temperature and gives thinking headroom on Claude 5.x models', async () => {
    const captured = {};
    const out = await call('claude-haiku-5-5', captured);
    expect(captured.url).toBe('https://api.anthropic.com/v1/messages');
    expect(captured.headers['x-api-key']).toBe('sk-ant-test');
    expect(captured.body.temperature).toBeUndefined();
    expect(captured.body.max_tokens).toBe(4096);
    expect(captured.body.output_config).toEqual({ effort: 'low' });
    expect(captured.body.system).toBe('sys');
    expect(out.text).toBe('Hello from Claude');
  });

  it('keeps temperature for older Claude models that accept it', async () => {
    const captured = {};
    await call('claude-3-5-haiku-latest', captured);
    expect(captured.body.temperature).toBe(0.2);
    expect(captured.body.max_tokens).toBe(700);
    expect(captured.body.output_config).toBeUndefined();
  });
});
