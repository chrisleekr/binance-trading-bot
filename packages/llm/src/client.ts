/**
 * The one primitive every provider implements: given a system prompt, a user
 * message, and a JSON Schema, return a JSON value that satisfies the schema. How
 * that constraint is enforced is provider-specific — Anthropic uses
 * `output_config.format`; OpenAI-compatible endpoints use `response_format: json_schema` — but
 * the seam hides that. The `improveConfig` assist method builds a request, calls
 * this, and zod-parses the result, so all prompt/TOON/parse logic is written once
 * regardless of provider.
 */
export interface StructuredRequest {
  /** Schema name: `[a-zA-Z0-9_-]{1,64}`. OpenAI `json_schema.name`; Anthropic has no slot for it. */
  readonly name: string;
  readonly systemText: string;
  readonly user: string;
  /** JSON Schema the returned value must satisfy. */
  readonly schema: object;
  /** Room for the answer alone. A provider whose thinking shares the limit adds its own. */
  readonly maxTokens: number;
}

export interface LlmClient {
  /** False when no usable credential/config for the selected provider; methods then reject. */
  readonly available: boolean;
  /** Returns a JSON value matching `req.schema`. Throws on transport error, truncation, or unparseable output. */
  generateStructured(req: StructuredRequest): Promise<unknown>;
}
