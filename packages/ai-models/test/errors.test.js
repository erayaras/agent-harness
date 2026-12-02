// The classifier against errors built by the SDK versions the consumers lock (another consumer: @anthropic-ai/sdk 0.135.0,
// agent-config 1.12.0 and openai 7.62.0), through each SDK's own APIError.generate, as a failed request makes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Anthropic0 from 'anthropic-sdk-0';
import Anthropic1 from 'anthropic-sdk-1';
import OpenAI7 from 'openai-sdk-7';
import { classifyError, isLowBalanceMessage } from '../src/errors.js';

const LOW = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.';
const headers = (extra = {}) => new Headers({ 'request-id': 'req_011', ...extra });
const anthropicBody = (type, message) => ({ type: 'error', error: { type, message } });

for (const [name, SDK] of [['0.135.0', Anthropic0], ['1.12.0', Anthropic1]]) {
  const make = (status, body, h = headers()) => SDK.APIError.generate(status, body, undefined, h);

  test(`anthropic ${name}: the low-credit 400 is no_credit`, () => {
    const r = classifyError('anthropic', make(400, anthropicBody('invalid_request_error', LOW)));
    assert.equal(r.reason, 'no_credit');
    assert.equal(r.status, 400);
    assert.equal(r.type, 'invalid_request_error');
    assert.equal(r.requestId, 'req_011');
    assert.equal(JSON.stringify(r).includes('credit balance'), false, 'no provider message in the result');
  });

  test(`anthropic ${name}: an ordinary 400 is bad_request`, () => {
    const r = classifyError('anthropic', make(400, anthropicBody('invalid_request_error', 'max_tokens: field required')));
    assert.equal(r.reason, 'bad_request');
  });

  test(`anthropic ${name}: a 400 that quotes the low-credit sentence is not no_credit`, () => {
    const r = classifyError('anthropic', make(400, anthropicBody('invalid_request_error', `messages.0.content: text "${LOW}" is too long`)));
    assert.equal(r.reason, 'bad_request');
  });

  test(`anthropic ${name}: 402 and billing_error are no_credit`, () => {
    assert.equal(classifyError('anthropic', make(402, anthropicBody('api_error', 'payment required'))).reason, 'no_credit');
    assert.equal(classifyError('anthropic', make(400, anthropicBody('billing_error', 'billing'))).reason, 'no_credit');
  });

  test(`anthropic ${name}: statuses map to their reasons`, () => {
    const cases = [[401, 'authentication_error', 'auth'], [403, 'permission_error', 'permission'], [404, 'not_found_error', 'not_found'],
      [429, 'rate_limit_error', 'rate_limited'], [529, 'overloaded_error', 'overloaded'], [500, 'api_error', 'server'], [413, 'request_too_large', 'bad_request']];
    for (const [status, type, reason] of cases) assert.equal(classifyError('anthropic', make(status, anthropicBody(type, 'x'))).reason, reason, `${status}`);
  });

  test(`anthropic ${name}: retry-after is read from a 429`, () => {
    const r = classifyError('anthropic', make(429, anthropicBody('rate_limit_error', 'slow down'), headers({ 'retry-after': '30' })));
    assert.equal(r.retryAfterSeconds, 30);
  });

  test(`anthropic ${name}: the request id comes from the error body when no header carries it`, () => {
    const err = SDK.APIError.generate(400, { ...anthropicBody('invalid_request_error', LOW), request_id: 'req_body' }, undefined, new Headers());
    assert.equal(classifyError('anthropic', err).requestId, 'req_body');
  });

  test(`anthropic ${name}: a connection error has no status and is unknown`, () => {
    const r = classifyError('anthropic', new SDK.APIConnectionError({ message: 'socket hang up' }));
    assert.equal(r.reason, 'unknown');
    assert.equal(r.status, null);
  });
}

test('anthropic: a Message Batches item error, at each level a consumer holds it', () => {
  const result = { type: 'errored', error: anthropicBody('invalid_request_error', LOW) };
  assert.equal(classifyError('anthropic', result).reason, 'no_credit');
  assert.equal(classifyError('anthropic', result.error).reason, 'no_credit');
  assert.equal(classifyError('anthropic', { type: 'errored', error: anthropicBody('billing_error', 'x') }).reason, 'no_credit');
  assert.equal(classifyError('anthropic', { type: 'errored', error: anthropicBody('invalid_request_error', 'bad') }).reason, 'unknown');
  assert.equal(classifyError('anthropic', { type: 'errored', error: anthropicBody('overloaded_error', 'x') }).reason, 'overloaded');
  const withId = { type: 'errored', error: { ...anthropicBody('invalid_request_error', LOW), request_id: 'req_batch' } };
  assert.equal(classifyError('anthropic', withId).requestId, 'req_batch', 'batch item');
  assert.equal(classifyError('anthropic', withId.error).requestId, 'req_batch', 'bare body');
});

test('openai 7.62.0: insufficient_quota is no_credit, other errors by status', () => {
  const make = (status, error) => OpenAI7.APIError.generate(status, { error }, undefined, new Headers({ 'x-request-id': 'req_oa' }));
  const quota = classifyError('openai', make(429, { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' }));
  assert.equal(quota.reason, 'no_credit');
  assert.equal(quota.requestId, 'req_oa');
  assert.equal(classifyError('openai', make(429, { message: 'Rate limit reached', type: 'requests', code: 'rate_limit_exceeded' })).reason, 'rate_limited');
  assert.equal(classifyError('openai', make(400, { message: 'bad', type: 'invalid_request_error', code: null })).reason, 'bad_request');
});

test('an unknown provider is a programming error', () => {
  assert.throws(() => classifyError('other', {}), TypeError);
});

test('isLowBalanceMessage matches only the sentence at the start', () => {
  assert.equal(isLowBalanceMessage(LOW), true);
  assert.equal(isLowBalanceMessage(`x ${LOW}`), false);
  assert.equal(isLowBalanceMessage(undefined), false);
});
