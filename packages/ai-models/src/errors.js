// Provider error classification over the structured fields of an error, with no SDK import: the same function reads
// an error thrown by any version of the Anthropic or OpenAI SDK (they keep `status`, `headers` and the parsed body
// `error`), a Message Batches item's error, or a plain object shaped like one. It returns a reason and safe fields
// only (status, provider error type and code, request id, retry-after seconds), never the provider's message, which
// can echo request content.

// Anthropic answers a request it cannot bill with 402, with error type `billing_error`, or with 400
// `invalid_request_error` whose message starts with this sentence (measured 23 Nov 2026 on an account out of credit).
// Only the provider's own sentence at the start counts, so a validation error that quotes it is not a credit stop.
export const isLowBalanceMessage = (message) =>
  /^Your credit balance is too low to access the Anthropic API/.test(String(message ?? ''));

const pick = (...values) => values.find((v) => v !== undefined && v !== null);
const str = (v) => (typeof v === 'string' && v !== '' ? v : null);

function header(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return str(headers.get(name));
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? null : str(String(headers[key]));
}

// The body's error object: an SDK error keeps the parsed response body as `error` ({ type: 'error', error: {...} });
// a batch item's result keeps it as `error` too; a bare body has it at the top.
function bodyError(err) {
  const e = err?.error;
  if (e && typeof e === 'object') return e.error && typeof e.error === 'object' ? e.error : e;
  return err && typeof err === 'object' ? err : {};
}

const base = (err, body) => {
  const status = Number.isInteger(err?.status) ? err.status : null;
  const retry = Number(header(err?.headers, 'retry-after'));
  return {
    status,
    type: str(body.type) ?? str(err?.type),
    code: str(body.code) ?? str(err?.code),
    // The SDK's own field, the error body's `request_id` (an SDK error keeps the body as `error`; a batch item result
    // too; a bare body has it at the top), then the response headers.
    requestId: pick(str(err?.requestID), str(err?.request_id), str(err?.error?.request_id), header(err?.headers, 'request-id'),
      header(err?.headers, 'x-request-id')) ?? null,
    retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : null,
  };
};

// Reason from the status alone, when nothing more specific applies.
function byStatus(status) {
  if (status === null) return 'unknown';
  if (status === 401) return 'auth';
  if (status === 403) return 'permission';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 529) return 'overloaded';
  if (status >= 500) return 'server';
  if (status >= 400) return 'bad_request';
  return 'unknown';
}

// One of: no_credit, auth, permission, not_found, rate_limited, overloaded, server, bad_request, unknown (no HTTP
// status and no recognised error type: a timeout, a connection error, or a non-provider error).
export function classifyError(provider, err) {
  const body = bodyError(err);
  const out = base(err, body);
  if (provider === 'anthropic') {
    const lowBalance = out.type === 'invalid_request_error' && isLowBalanceMessage(body.message)
      && (out.status === 400 || out.status === null);
    if (out.status === 402 || out.type === 'billing_error' || lowBalance) return { reason: 'no_credit', ...out };
    if (out.status === null && out.type === 'overloaded_error') return { reason: 'overloaded', ...out };
    if (out.status === null && out.type === 'rate_limit_error') return { reason: 'rate_limited', ...out };
    return { reason: byStatus(out.status), ...out };
  }
  if (provider === 'openai') {
    if (out.code === 'insufficient_quota' || out.type === 'insufficient_quota') return { reason: 'no_credit', ...out };
    return { reason: byStatus(out.status), ...out };
  }
  throw new TypeError(`unknown provider ${provider}`);
}
