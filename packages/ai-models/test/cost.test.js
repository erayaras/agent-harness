// Cost functions against the catalog's real tariffs; expected values worked out by hand from the published rates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCost, claudeUsage, openaiTextCost, openaiImageCost, openaiUsage } from '../src/index.js';

const M = 1e6;
const close = (actual, expected, msg) => assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${msg}: ${actual} != ${expected}`);

test('claudeUsage reads the Messages usage object, with and without the cache lifetime split', () => {
  assert.deepEqual(claudeUsage({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40,
    cache_creation: { ephemeral_5m_input_tokens: 15, ephemeral_1h_input_tokens: 25 } }),
  { inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWrite5mTokens: 15, cacheWrite1hTokens: 25 });
  assert.deepEqual(claudeUsage({ input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 40 }),
    { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWrite5mTokens: 40, cacheWrite1hTokens: 0 });
  assert.equal(claudeUsage(null), null);
});

test('Claude Opus 5.5: input, output, cache read and both cache writes', () => {
  // 4 + 20 + 0.20 + 5 + 8
  close(claudeCost('claude-opus-5-5', { inputTokens: M, outputTokens: M, cacheReadTokens: M, cacheWrite5mTokens: M, cacheWrite1hTokens: M }), 37.2, 'standard');
  // the alias resolves to its own entry, priced as published
  close(claudeCost('claude-haiku-4-5', { inputTokens: M, outputTokens: 0 }), 1, 'alias');
});

test('Claude Message Batches: batch input and output, cache rates times the batch multiplier', () => {
  // 2 + 10 + 0.20*0.5 + 5*0.5 + 8*0.5
  close(claudeCost('claude-opus-5-5', { inputTokens: M, outputTokens: M, cacheReadTokens: M, cacheWrite5mTokens: M, cacheWrite1hTokens: M }, { batch: true }), 18.6, 'batch');
});

test('Claude Haiku 5.5: the prompt threshold counts cache reads and writes and prices the whole request', () => {
  // at the threshold: low band, 100000 * (0.10 input) ... split 50000 input + 50000 cache read
  close(claudeCost('claude-haiku-5-5', { inputTokens: 50000, outputTokens: 1000, cacheReadTokens: 50000 }), (50000 * 0.1 + 50000 * 0.01 + 1000 * 0.5) / M, 'at threshold');
  // one cache-write token over: high band for every part
  close(claudeCost('claude-haiku-5-5', { inputTokens: 50000, outputTokens: 1000, cacheReadTokens: 50000, cacheWrite1hTokens: 1 }),
    (50000 * 0.5 + 50000 * 0.05 + 1000 * 2.5 + 1 * 1) / M, 'over threshold');
  // batch over the threshold: 0.25 input, 1.25 output, 5-minute write 0.625 * 0.5
  close(claudeCost('claude-haiku-5-5', { inputTokens: 200000, outputTokens: 1000, cacheWrite5mTokens: 1000 }, { batch: true }),
    (200000 * 0.25 + 1000 * 1.25 + 1000 * 0.625 * 0.5) / M, 'batch over threshold');
});

test('Claude usage it cannot price is null', () => {
  const u = { inputTokens: 1, outputTokens: 1 };
  assert.equal(claudeCost('claude-opus-9', u), null, 'unknown model');
  assert.equal(claudeCost('claude-3-opus-20240229', u), null, 'listed without a tariff');
  assert.equal(claudeCost('gpt-6.2-sol', u), null, 'another provider');
  assert.equal(claudeCost('claude-opus-5-5', { inputTokens: 1 }), null, 'missing output');
  assert.equal(claudeCost('claude-opus-5-5', { inputTokens: -1, outputTokens: 1 }), null, 'negative');
  assert.equal(claudeCost('claude-opus-5-5', null), null, 'no usage');
});

test('openaiUsage reads the Responses and Chat Completions shapes', () => {
  assert.deepEqual(openaiUsage({ input_tokens: 100, output_tokens: 5, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10,
    cache_write_tokens_details: { ttl_12h_tokens: 4, ttl_30m_tokens: 6 } } }),
  { inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 10, cacheWrite12hTokens: 4, imageInputTokens: 0, outputTokens: 5 });
  assert.deepEqual(openaiUsage({ prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } }),
    { inputTokens: 100, cachedTokens: 40, cacheWriteTokens: 0, cacheWrite12hTokens: 0, imageInputTokens: 0, outputTokens: 5 });
  // the Images API usage of a real gpt-image-2.6-sunburst edit
  assert.deepEqual(openaiUsage({ input_tokens: 1065, input_tokens_details: { image_tokens: 1024, text_tokens: 41 }, output_tokens: 824 }),
    { inputTokens: 1065, cachedTokens: 0, cacheWriteTokens: 0, cacheWrite12hTokens: 0, imageInputTokens: 1024, outputTokens: 824 });
});

test('GPT-6.2 Sol: standard rates, cached input and 30-minute cache writes, long context over 272K', () => {
  // 600 uncached * 2 + 300 cached * 0.10 + 100 written * 2.50 + 50 output * 10
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 1000, cachedTokens: 300, cacheWriteTokens: 100, outputTokens: 50 }), (600 * 2 + 300 * 0.1 + 100 * 2.5 + 50 * 10) / M, 'short');
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 272000, outputTokens: 0 }), 272000 * 2 / M, 'at threshold');
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 272001, outputTokens: 10 }), (272001 * 4 + 10 * 15) / M, 'over threshold');
});

test('GPT-6.2 Sol: 12-hour cache writes at their own rate', () => {
  // 600 uncached * 2 + 100 written for 30 minutes * 2.50 + 300 written for 12 hours * 5
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 1000, cacheWriteTokens: 400, cacheWrite12hTokens: 300, outputTokens: 0 }),
    (600 * 2 + 100 * 2.5 + 300 * 5) / M, '12h');
  assert.equal(openaiTextCost('gpt-6.2-sol', { inputTokens: 1000, cacheWriteTokens: 1, cacheWrite12hTokens: 2, outputTokens: 0 }), null, '12h over all writes');
});

test('GPT-6.2 Astra: usage the unpublished cache rule would place in either band is unpriced', () => {
  assert.equal(openaiTextCost('gpt-6.2-astra', { inputTokens: 272001, cachedTokens: 1, outputTokens: 0 }), null);
  close(openaiTextCost('gpt-6.2-astra', { inputTokens: 300000, cachedTokens: 1, outputTokens: 0 }), (299999 * 16 + 1 * 0.8) / M, 'over either way');
});

test('GPT-6.2 Sol: cached input counts toward the long-context threshold (measured)', () => {
  // A request of the measured shape: 381568 input, 380463 of them cached, 1102 written, 1965 output; long rates:
  // 3 uncached * 4 + 380463 cached * 0.20 + 1102 written * 5 + 1965 output * 15
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 381568, cachedTokens: 380463, cacheWriteTokens: 1102, outputTokens: 1965 }),
    (3 * 4 + 380463 * 0.2 + 1102 * 5 + 1965 * 15) / M, 'over with cached input');
  close(openaiTextCost('gpt-6.2-sol', { inputTokens: 272000, cachedTokens: 271000, outputTokens: 0 }), (1000 * 2 + 271000 * 0.1) / M, 'at threshold');
});

test('OpenAI rows with effective dates are chosen by the serving time', () => {
  const u = { inputTokens: 1000, outputTokens: 1000 };
  // gpt-5.6-sol standard rows run through 2026-11-30 (UTC): 1000 * 4 + 1000 * 20
  close(openaiTextCost('gpt-5.6-sol', u, { at: new Date('2026-11-30T23:59:00Z') }), 0.024, 'last day');
  assert.equal(openaiTextCost('gpt-5.6-sol', u, { at: new Date('2026-12-01T00:00:00Z') }), null, 'after');
  assert.equal(openaiTextCost('gpt-5.6-sol', u, { at: new Date('nonsense') }), null, 'invalid date');
  assert.equal(openaiTextCost('gpt-5.6-sol', u), null, 'no serving time: the cost would depend on the clock');
  close(openaiTextCost('gpt-6.2-sol', u), 0.012, 'a model without dated rows needs no serving time');
});

test('OpenAI text usage it cannot price is null', () => {
  const u = { inputTokens: 10, outputTokens: 10 };
  assert.equal(openaiTextCost('gpt-none', u), null, 'unknown model');
  assert.equal(openaiTextCost('claude-opus-5-5', u), null, 'another provider');
  assert.equal(openaiTextCost('gpt-6.2-astra-healthcare', u), null, 'short and long rows without a published threshold');
  assert.equal(openaiTextCost('gpt-image-2.6-sunburst', u), null, 'output tokens meet an unpublished text output rate');
  assert.equal(openaiTextCost('gpt-6.2-sol', { inputTokens: 10, cachedTokens: 11, outputTokens: 0 }), null, 'cached over input');
  assert.equal(openaiTextCost('gpt-6.2-sol', { inputTokens: 10 }), null, 'missing output');
});

test('OpenAI Images: text input, image input and image output at the standard rows', () => {
  // 41 text * 5 + 1024 image * 8 + 824 output * 30 (the agent-config ledger booked this edit as $0.0331)
  close(openaiImageCost('gpt-image-2.6-sunburst', { inputTokens: 1065, imageInputTokens: 1024, outputTokens: 824 }), 0.033117, 'edit');
  close(openaiImageCost('gpt-image-2.6-flare', { inputTokens: 29, outputTokens: 824 }), (29 * 5 + 824 * 30) / M, 'generation');
});

test('OpenAI Images usage it cannot price is null', () => {
  assert.equal(openaiImageCost('gpt-image-2.6-sunburst', { inputTokens: 100, imageInputTokens: 50, cachedTokens: 10, outputTokens: 1 }), null, 'cached split unknown');
  assert.equal(openaiImageCost('gpt-image-2.6-sunburst', { inputTokens: 100, imageInputTokens: 50, cacheWriteTokens: 10, outputTokens: 1 }), null, 'cache-write split unknown');
  assert.equal(openaiImageCost('gpt-image-2.6-sunburst', { inputTokens: 10, imageInputTokens: 11, outputTokens: 1 }), null, 'image over input');
  assert.equal(openaiImageCost('gpt-6.2-sol', { inputTokens: 10, outputTokens: 1 }), null, 'not an image tariff');
  assert.equal(openaiImageCost('gpt-image-none', { inputTokens: 10, outputTokens: 1 }), null, 'unknown model');
});
