import type Anthropic from '@anthropic-ai/sdk';
import type { LlmClient, StructuredRequest } from '../client.js';

/**
 * How the client authenticates. `apikey` uses a Console `sk-ant-api-...` key; `oauth` uses a Claude Code subscription `sk-ant-oat-...` token. SDK v1 sends both as `Authorization: Bearer`, but the two credentials are still not interchangeable: an OAuth token gets the throttled quota pool unless the identifier block below is present.
 */
type AuthMode = 'apikey' | 'oauth';

/**
 * Anthropic gates `sk-ant-oat-...` OAuth tokens to a throttled quota pool unless
 * the FIRST system block is exactly this string. Without it, Sonnet/Opus return
 * 429 rate_limit_error. The gate is an exact match on the whole first block, so
 * the identifier must stand alone as block 0 (array form) with the caller's real
 * system text following as block 1. Console API keys are unaffected.
 */
export const CLAUDE_CODE_IDENTIFIER = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Shape the `system` field. The caller's text always carries `cache_control` so
 * repeat calls stay cheap. On the OAuth path, prepend the Claude Code identifier
 * as a standalone first block (see {@link CLAUDE_CODE_IDENTIFIER}).
 *
 * @internal exported for tests only.
 */
export function buildSystemBlocks(
  authMode: AuthMode,
  callerText: string,
): Anthropic.TextBlockParam[] {
  const callerBlock: Anthropic.TextBlockParam = {
    type: 'text',
    text: callerText,
    cache_control: { type: 'ephemeral' },
  };
  if (authMode === 'apikey') return [callerBlock];
  return [{ type: 'text', text: CLAUDE_CODE_IDENTIFIER }, callerBlock];
}

/**
 * Reads the JSON answer out of a finished turn. Any other stop reason is rejected first, because the text it carries can be cut off or break the schema and would otherwise surface as an opaque parse error.
 *
 * @param message - The completed streamed response.
 * @returns The JSON value in the last text block; the caller validates its shape.
 */
const structuredOutput = (message: Anthropic.Message): unknown => {
  // A max_tokens cutoff yields truncated JSON that fails to parse with an opaque message; surface the real cause so the operator can retry.
  if (message.stop_reason === 'max_tokens') {
    throw new Error('llm: response truncated at max_tokens');
  }
  // A refusal or schema failure can carry partial JSON, so only a finished turn is parsed.
  if (message.stop_reason !== 'end_turn') {
    throw new Error(`llm: no usable response (${message.stop_reason})`);
  }
  const block = message.content.findLast((b) => b.type === 'text');
  if (!block) throw new Error('llm: model returned no text');
  return JSON.parse(block.text);
};

/**
 * Native Anthropic client. Current Claude models reject a forced tool call, so the requested JSON Schema goes in `output_config.format` and the reply text is parsed as JSON. `@anthropic-ai/sdk` is a large dependency imported lazily on first call and memoised, so an app with assist disabled never loads it.
 */
export function createAnthropicClient(opts: {
  apiKey: string;
  oauthToken: string;
  model: string;
}): LlmClient {
  const apiKey = opts.apiKey.trim();
  const oauthToken = opts.oauthToken.trim();
  const available = Boolean(apiKey || oauthToken);
  if (!available) {
    return {
      available: false,
      generateStructured: async () => {
        throw new Error('llm: anthropic provider has no credential');
      },
    };
  }
  // Prefer the Console API key when both are set: it is the supported path with real quota. The OAuth token is the subscription fallback and needs the identifier block.
  const authMode: AuthMode = apiKey ? 'apikey' : 'oauth';
  type AnthropicClient = InstanceType<typeof import('@anthropic-ai/sdk').default>;
  let clientPromise: Promise<AnthropicClient> | null = null;
  const getClient = (): Promise<AnthropicClient> => {
    clientPromise ??= import('@anthropic-ai/sdk').then((m) =>
      authMode === 'apikey' ? new m.default({ apiKey }) : new m.default({ authToken: oauthToken }),
    );
    return clientPromise;
  };

  return {
    available: true,
    async generateStructured(req: StructuredRequest): Promise<unknown> {
      const client = await getClient();
      // Stream even though no caller reads progress: a streamed request keeps the
      // socket busy end-to-end (a full answer can take ~30s), so it never trips an
      // idle timeout at an intermediary. `finalMessage()` yields the same complete
      // message a non-streamed call would; harmless for the short calls too.
      const stream = client.messages.stream({
        model: opts.model,
        // Thinking counts toward this limit, so double the caller's answer budget.
        max_tokens: req.maxTokens * 2,
        system: buildSystemBlocks(authMode, req.systemText),
        output_config: {
          format: { type: 'json_schema', schema: req.schema as Record<string, unknown> },
        },
        messages: [{ role: 'user', content: req.user }],
      });
      return structuredOutput(await stream.finalMessage());
    },
  };
}
