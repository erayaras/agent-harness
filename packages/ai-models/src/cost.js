// Pure cost functions over the catalog's published tariffs. Every function takes the model id that SERVED the usage
// (the response's model; a fallback that split a response across models is priced one segment at a time, each with
// its own model) and normalized usage, and returns US dollars, or null when it cannot price that usage: an unknown
// model, an id with no tariff of its own (a family tariff link is not used: a snapshot can be priced apart from its
// family), a billing mode the tariff does not publish, a band the usage cannot be placed in, or missing usage fields.
// Estimates from public list rates; account-specific billing (regional processing uplifts, discounts) stays with the
// provider.
import { findModel } from './catalog.js';

const n = (v) => (v === undefined || v === null ? 0 : v);
const count = (v) => Number.isFinite(v) && v >= 0;
const tariffOf = (provider, model, kind) => {
  const m = findModel(provider, model);
  return m?.tariff?.kind === kind ? m.tariff : null;
};

// Dollars from [tokens, $ per 1M tokens, factor?] parts; null when tokens meet a rate that is not published.
function sum(parts) {
  if (parts.some(([tokens, rate]) => tokens > 0 && !Number.isFinite(rate))) return null;
  return parts.reduce((s, [tokens, rate, f = 1]) => s + (tokens > 0 ? tokens * rate * f : 0), 0) / 1e6;
}

// Anthropic usage as the Messages API reports it (`usage` of a message or a batch item's message), normalized.
// `cache_creation` splits cache writes by lifetime; a response without the split counts its writes as 5-minute ones.
export function claudeUsage(u) {
  if (!u) return null;
  const write = n(u.cache_creation_input_tokens);
  const oneHour = n(u.cache_creation?.ephemeral_1h_input_tokens);
  const fiveMin = u.cache_creation?.ephemeral_5m_input_tokens ?? write - oneHour;
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheWrite5mTokens: fiveMin,
    cacheWrite1hTokens: oneHour,
  };
}

// Cost of Claude usage: { inputTokens, outputTokens, cacheReadTokens, cacheWrite5mTokens, cacheWrite1hTokens }
// (input tokens are the uncached ones, as the API reports them), at standard speed. `batch` prices it as a Message
// Batches item: the band's batch input and output rates, and its cache rates times the published batch multiplier.
// A tariff with a prompt threshold (Claude Haiku 5.5) uses its over-threshold band for the whole request when the
// prompt is over the threshold; which cache tokens count toward the prompt is the threshold's own record.
export function claudeCost(model, usage, { batch = false } = {}) {
  const t = tariffOf('anthropic', model, 'anthropic-tokens');
  if (!t || !usage) return null;
  const u = { ...usage };
  for (const k of ['cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens']) u[k] = n(u[k]);
  if (![u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWrite5mTokens, u.cacheWrite1hTokens].every(count)) return null;
  let band = t.bands[0];
  if (t.threshold) {
    const th = t.threshold;
    const prompt = u.inputTokens + (th.includesCacheReads ? u.cacheReadTokens : 0)
      + (th.includesCacheWrites ? u.cacheWrite5mTokens + u.cacheWrite1hTokens : 0);
    band = t.bands.find((b) => b.band === (prompt > th.inputTokens ? 'over-threshold' : 'up-to-threshold'));
  }
  if (!band) return null;
  let input = band.input, output = band.output, cacheFactor = 1;
  if (batch) {
    if (!band.batch || !Number.isFinite(band.batch.cacheRateMultiplier)) return null;
    ({ input, output } = band.batch);
    cacheFactor = band.batch.cacheRateMultiplier;
  }
  return sum([[u.inputTokens, input], [u.outputTokens, output], [u.cacheReadTokens, band.cacheRead, cacheFactor],
    [u.cacheWrite5mTokens, band.cacheWrite5m, cacheFactor], [u.cacheWrite1hTokens, band.cacheWrite1h, cacheFactor]]);
}

// OpenAI Responses or Chat usage, normalized. `input_tokens` (or `prompt_tokens`) is the whole input, cached and
// cache-written tokens included. `cache_write_tokens_details` splits writes by retention; a response without the
// split counts its writes as 30-minute ones (the default retention).
export function openaiUsage(u) {
  if (!u) return null;
  const d = u.input_tokens_details ?? u.prompt_tokens_details ?? {};
  return {
    inputTokens: u.input_tokens ?? u.prompt_tokens,
    cachedTokens: n(d.cached_tokens),
    cacheWriteTokens: n(d.cache_write_tokens),
    cacheWrite12hTokens: n(d.cache_write_tokens_details?.ttl_12h_tokens),
    imageInputTokens: n(d.image_tokens),
    outputTokens: u.output_tokens ?? u.completion_tokens,
  };
}

// The calendar day of `at` in a row's time zone (UTC when the row names none), as YYYY-MM-DD.
const dayIn = (at, timeZone = 'UTC') =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const dated = (r) => Boolean(r.effectiveFrom || r.effectiveThrough);

// The standard-tier rows of one modality, priced per 1M tokens, in effect at `at`: a row with an effective-from or
// effective-through day applies only between those days, inclusive, in its own time zone. Null when such a row is
// among them and `at` is not given (the cost would depend on the clock) or is not a valid date.
function standardRows(t, modality, at) {
  const rows = t.rows.filter((r) => r.tier === 'standard' && r.modality === modality && r.unit === 'per_1m_tokens');
  if (!rows.some(dated)) return rows;
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return null;
  return rows.filter((r) => {
    if (!dated(r)) return true;
    const day = dayIn(at, r.effectiveTimezone ?? 'UTC');
    return (!r.effectiveFrom || day >= r.effectiveFrom) && (!r.effectiveThrough || day <= r.effectiveThrough);
  });
}

// Cost of OpenAI text usage: { inputTokens (whole input), cachedTokens, cacheWriteTokens (all writes),
// cacheWrite12hTokens (those of them with 12-hour retention), outputTokens }, at the standard tier. A tariff with
// short and long context rows uses the long one for the whole request when the input is over the threshold; where the
// provider does not say whether cached tokens count toward it, usage that the two readings place in different bands
// is unpriced. `at` is when the request was served; it is needed only for a model whose rows have effective dates.
export function openaiTextCost(model, usage, { at } = {}) {
  const t = tariffOf('openai', model, 'openai');
  if (!t || !usage) return null;
  const cached = n(usage.cachedTokens), written = n(usage.cacheWriteTokens), long = n(usage.cacheWrite12hTokens);
  if (![usage.inputTokens, usage.outputTokens, cached, written, long].every(count) || cached + written > usage.inputTokens
    || long > written) return null;
  const rows = standardRows(t, 'text', at);
  if (!rows) return null;
  let context = null;
  if (rows.some((r) => r.context)) {
    if (!t.threshold) return null;
    const whole = usage.inputTokens > t.threshold.inputTokens;
    const uncached = usage.inputTokens - cached > t.threshold.inputTokens;
    const counts = t.threshold.cachedInputCounts;
    const over = counts === true ? whole : counts === false ? uncached : whole === uncached ? whole : null;
    if (over === null) return null;
    context = over ? 'long' : 'short';
  }
  const match = rows.filter((r) => (r.context ?? null) === context);
  if (match.length !== 1) return null;
  const r = match[0];
  return sum([[usage.inputTokens - cached - written, r.input], [cached, r.cachedInput],
    [written - long, r.cacheWrite30m], [long, r.cacheWrite12h], [usage.outputTokens, r.output]]);
}

// Cost of OpenAI Images usage: { inputTokens (text and image input), imageInputTokens, outputTokens }, at the
// standard tier. Text input is priced at the text row, image input and all output at the image row. Usage that
// reports cached or cache-written tokens is unpriced: it does not say how they split between text and image. `at` as
// for text.
export function openaiImageCost(model, usage, { at } = {}) {
  const t = tariffOf('openai', model, 'openai');
  if (!t || !usage) return null;
  const image = n(usage.imageInputTokens);
  if (![usage.inputTokens, usage.outputTokens, image].every(count) || image > usage.inputTokens) return null;
  if (n(usage.cachedTokens) > 0 || n(usage.cacheWriteTokens) > 0) return null;
  const text = standardRows(t, 'text', at), img = standardRows(t, 'image', at);
  if (!text || !img || text.length !== 1 || img.length !== 1) return null;
  return sum([[usage.inputTokens - image, text[0].input], [image, img[0].input], [usage.outputTokens, img[0].output]]);
}
