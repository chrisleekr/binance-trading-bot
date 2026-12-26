import { beforeEach, describe, expect, it, vi } from 'vitest';

interface StreamReq {
  system: { type: string; text: string; cache_control?: unknown }[];
  tools?: unknown;
  tool_choice?: unknown;
  output_config: { format: { type: string; schema: unknown } };
  max_tokens: number;
  messages: { role: string; content: string }[];
}

const streamCalls: StreamReq[] = [];
const ctorArgs: unknown[] = [];
let nextFinal: unknown;

class MockAnthropic {
  constructor(args: unknown) {
    ctorArgs.push(args);
  }
  messages = {
    stream: (req: StreamReq) => {
      streamCalls.push(req);
      return { finalMessage: async () => nextFinal };
    },
  };
}

vi.mock('@anthropic-ai/sdk', () => ({ default: MockAnthropic }));

import {
  buildSystemBlocks,
  CLAUDE_CODE_IDENTIFIER,
  createAnthropicClient,
} from '../../src/providers/anthropic.js';

const req = {
  name: 'emit',
  systemText: 'sys',
  user: 'u',
  schema: { type: 'object' },
  maxTokens: 128,
};

beforeEach(() => {
  streamCalls.length = 0;
  ctorArgs.length = 0;
  // An earlier text block can hold unfinished JSON, so the client has to pick the last one.
  nextFinal = {
    stop_reason: 'end_turn',
    content: [
      { type: 'thinking', thinking: '', signature: 's' },
      { type: 'text', text: '{"ok":' },
      { type: 'text', text: '{"ok":1}' },
    ],
  };
});

describe('buildSystemBlocks', () => {
  it('emits a single cached caller block on the API-key path', () => {
    expect(buildSystemBlocks('apikey', 'do the thing')).toEqual([
      { type: 'text', text: 'do the thing', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('prepends the Claude Code identifier as a standalone first block on the OAuth path', () => {
    const blocks = buildSystemBlocks('oauth', 'do the thing');
    expect(blocks[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTIFIER });
    expect(blocks[1]).toEqual({
      type: 'text',
      text: 'do the thing',
      cache_control: { type: 'ephemeral' },
    });
  });
});

describe('createAnthropicClient', () => {
  it('is unavailable with no credential and rejects', async () => {
    const client = createAnthropicClient({ apiKey: '', oauthToken: '', model: 'm' });
    expect(client.available).toBe(false);
    await expect(client.generateStructured(req)).rejects.toThrow(/no credential/);
  });

  it('requests the schema without a forced tool and returns the parsed JSON on the API-key path', async () => {
    const client = createAnthropicClient({ apiKey: 'sk-test', oauthToken: '', model: 'm' });
    const out = await client.generateStructured(req);
    expect(out).toEqual({ ok: 1 });
    expect(ctorArgs[0]).toEqual({ apiKey: 'sk-test' });
    const call = streamCalls[0];
    expect(call).not.toHaveProperty('tools');
    expect(call).not.toHaveProperty('tool_choice');
    expect(call.output_config).toEqual({
      format: { type: 'json_schema', schema: { type: 'object' } },
    });
    expect(call.max_tokens).toBe(256);
    // API-key path: no identifier block, just the cached caller block.
    expect(call.system).toEqual([
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('uses the OAuth token and prepends the identifier block', async () => {
    const client = createAnthropicClient({ apiKey: '', oauthToken: 'oat', model: 'm' });
    await client.generateStructured(req);
    expect(ctorArgs[0]).toEqual({ authToken: 'oat' });
    expect(streamCalls[0].system[0]).toEqual({ type: 'text', text: CLAUDE_CODE_IDENTIFIER });
  });

  it('throws a clear error when the response is truncated at max_tokens', async () => {
    nextFinal = { stop_reason: 'max_tokens', content: [] };
    const client = createAnthropicClient({ apiKey: 'sk-test', oauthToken: '', model: 'm' });
    await expect(client.generateStructured(req)).rejects.toThrow(/truncated/);
  });

  it.each(['refusal', 'schema_enforcement_failed'])(
    'reports %s instead of parsing the partial JSON',
    async (stop_reason) => {
      nextFinal = { stop_reason, content: [{ type: 'text', text: '{"ok":1}' }] };
      const client = createAnthropicClient({ apiKey: 'sk-test', oauthToken: '', model: 'm' });
      await expect(client.generateStructured(req)).rejects.toThrow(stop_reason);
    },
  );

  it('throws when the model returns no text', async () => {
    nextFinal = { stop_reason: 'end_turn', content: [] };
    const client = createAnthropicClient({ apiKey: 'sk-test', oauthToken: '', model: 'm' });
    await expect(client.generateStructured(req)).rejects.toThrow(/returned no text/);
  });
});
