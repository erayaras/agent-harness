// Types for @erayaras/ai-models (src/ is plain ESM JavaScript).

export type Provider = 'anthropic' | 'openai';
/** 'unconfirmed': the provider names the id but publishes no status for it. */
export type ModelStatus = 'active' | 'deprecated' | 'retired' | 'unconfirmed';

/** One Claude price band, $ per 1M tokens; null where the provider publishes no rate. */
// Catalog entries are deeply frozen at runtime, so every catalog type is read-only.
export type AnthropicBand = Readonly<{
  /** null for a single band; 'up-to-threshold' / 'over-threshold' for a tariff with a prompt threshold. */
  band: null | 'up-to-threshold' | 'over-threshold';
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
  /** Message Batches rates; cache rates are the band's times `cacheRateMultiplier`. null when not published. */
  batch: Readonly<{ discountPercent: number; input: number; output: number; cacheRateMultiplier: number }> | null;
}>;
export type AnthropicTariff = Readonly<{
  kind: 'anthropic-tokens';
  bands: readonly AnthropicBand[];
  /** The over-threshold band applies to the whole request when the prompt is over `inputTokens` (Claude Haiku 5.5). */
  threshold: Readonly<{ inputTokens: number; includesCacheReads: boolean; includesCacheWrites: boolean }> | null;
  /** Fast mode rates as published (data only; no cost function uses them). */
  fast: Readonly<Record<string, unknown>> | null;
  /** Rate factor for US-only inference where published. */
  usInferenceMultiplier: number | null;
}>;

/** One published OpenAI price row in its own unit and tier, as the pricing pages give it. */
export type OpenaiPriceRow = Readonly<{
  tier: string;
  modality: string;
  /** e.g. 'per_1m_tokens', 'per_image', 'per_minute', 'per_second'. */
  unit: string;
  context: null | 'short' | 'long';
  input?: number | null;
  output?: number | null;
  cachedInput?: number | null;
  cacheWrite30m?: number | null;
  cacheWrite12h?: number | null;
  source: string;
  currency: 'USD';
  [field: string]: unknown;
}>;
export type OpenaiTariff = Readonly<{
  kind: 'openai';
  rows: readonly OpenaiPriceRow[];
  /** Long-context rows apply to the whole request when the input is over `inputTokens`; `cachedInputCounts` null
   *  when the provider does not say whether cached tokens count toward it. */
  threshold: Readonly<{ inputTokens: number; cachedInputCounts: boolean | null }> | null;
  /** Other published pricing rules (background discounts, regional uplift, ...), as data. */
  rules: Readonly<Record<string, unknown>> | null;
}>;
export type Tariff = AnthropicTariff | OpenaiTariff;

export type Model = Readonly<{
  provider: Provider;
  /** Exact API model id; an alias or dated snapshot is its own entry. */
  id: string;
  name: string | null;
  /** The id this alias resolves to, or null. */
  aliasOf: string | null;
  status: ModelStatus;
  /** YYYY-MM-DD dates; null when not published. `retires` is when a deprecated model retires or a retired one did. */
  deprecated: string | null;
  retires: string | null;
  /** Earliest published retirement date of an active Claude model. */
  retiresNotBefore: string | null;
  /** Access limited by the provider ('verified-organizations', 'Approved organizations', ...); 'unpublished' when the
   *  provider does not say; null when open. */
  access: string | null;
  /** null where unpublished (retired Claude models, some OpenAI ids). */
  inputModalities: readonly string[] | null;
  outputModalities: readonly string[] | null;
  /** API surfaces it is served on, e.g. 'v1/messages', 'v1/messages/batches', 'v1/responses', 'v1/batch'; null where unpublished. */
  surfaces: readonly string[] | null;
  /** Context window in tokens (Claude only). */
  contextWindow: number | null;
  /** The id's own published tariff, or null. */
  tariff: Tariff | null;
  /** OpenAI: the family entry whose tariff the provider lists for this id; not used by the cost functions. */
  familyTariff: string | null;
  /** Provider notes on pricing, availability and evidence. */
  notes: Readonly<{ pricing?: string; availability?: string; evidence?: string }>;
  /** Other provider-specific fields (snapshot ids, reasoning, open weights, lifecycle events, ...). */
  details: Readonly<Record<string, unknown>>;
  sources: readonly string[];
  /** YYYY-MM-DD the sources were read. */
  checked: string;
}>;

export const MODELS: readonly Model[];
export function findModel(provider: Provider, id: string): Model | null;
export function listModels(filter?: { provider?: Provider; status?: ModelStatus; surface?: string; output?: string }): Model[];

export type ClaudeUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
};
/** Normalizes the Messages API `usage` object. */
export function claudeUsage(usage: unknown): ClaudeUsage | null;
/** US dollars, or null when the usage cannot be priced. `model` is the model that served the usage. */
export function claudeCost(model: string, usage: ClaudeUsage | null, options?: { batch?: boolean }): number | null;

export type OpenaiUsage = {
  /** The whole input, cached and cache-written tokens included. */
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  /** All cache-written input tokens; `cacheWrite12hTokens` of them with 12-hour retention, the rest 30-minute. */
  cacheWriteTokens?: number;
  cacheWrite12hTokens?: number;
  imageInputTokens?: number;
};
/** Normalizes a Responses or Chat Completions `usage` object. */
export function openaiUsage(usage: unknown): OpenaiUsage | null;
/** `at`: when the request was served. Price rows with effective dates are chosen by it; for a model that has such rows
 *  the cost is null without it (no clock is read). */
export function openaiTextCost(model: string, usage: OpenaiUsage | null, options?: { at?: Date }): number | null;
export function openaiImageCost(model: string, usage: OpenaiUsage | null, options?: { at?: Date }): number | null;

export type ErrorReason = 'no_credit' | 'auth' | 'permission' | 'not_found' | 'rate_limited' | 'overloaded' | 'server' | 'bad_request' | 'unknown';
export type ClassifiedError = {
  reason: ErrorReason;
  status: number | null;
  /** The provider's error type (e.g. 'invalid_request_error'), never its message. */
  type: string | null;
  code: string | null;
  requestId: string | null;
  retryAfterSeconds: number | null;
};
/** Classifies an SDK error, a Message Batches item error or a bare error body by its structured fields. */
export function classifyError(provider: Provider, error: unknown): ClassifiedError;
export function isLowBalanceMessage(message: unknown): boolean;
