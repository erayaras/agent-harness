// API clients for the fleet keys. Keys are read from the secret files and never printed:
// Claude: ~/.secrets/claude/api.env (FLEET_ANTHROPIC_KEY_A / _B; default workspace, so no workspace header).
// OpenAI: ~/.secrets/openai/api.env (OPENAI_API_KEY).
// The endpoints are fixed here, so a process-wide ANTHROPIC_BASE_URL or OPENAI_BASE_URL cannot send a key elsewhere.
// The SDKs also read headers (ANTHROPIC_CUSTOM_HEADERS, OPENAI_CUSTOM_HEADERS, OPENAI_ORG_ID, OPENAI_PROJECT_ID)
// and debug logging that prints requests (ANTHROPIC_LOG, OPENAI_LOG) from the environment; these clients ignore
// all of them: the variables are removed from this process and the log level is fixed at warn.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

for (const name of ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS', 'ANTHROPIC_LOG', 'OPENAI_LOG']) delete process.env[name];

function readEnvFile(path) {
  const out = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export function claudeClient(slot = 'A') {
  const env = readEnvFile(join(homedir(), '.secrets/claude/api.env'));
  const apiKey = env[`FLEET_ANTHROPIC_KEY_${slot}`];
  if (!apiKey) throw new Error(`FLEET_ANTHROPIC_KEY_${slot} missing in ~/.secrets/claude/api.env`);
  return new Anthropic({ apiKey, baseURL: 'https://api.anthropic.com', logLevel: 'warn' });
}

export function openaiClient() {
  const env = readEnvFile(join(homedir(), '.secrets/openai/api.env'));
  if (!env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY missing in ~/.secrets/openai/api.env');
  return new OpenAI({ apiKey: env.OPENAI_API_KEY, baseURL: 'https://api.openai.com/v1', organization: null, project: null, logLevel: 'warn' });
}

// A short, safe description of an API error: HTTP status, error type and request id only,
// never the provider's message text (it can echo request content).
export function safeError(err) {
  const type = err?.error?.error?.type ?? err?.error?.type ?? err?.type ?? err?.name ?? 'Error';
  const requestId = err?.request_id ?? err?.requestID ?? err?.headers?.get?.('request-id') ?? err?.headers?.get?.('x-request-id') ?? '';
  return [err?.status ?? '', type, requestId].filter(Boolean).join(' ');
}
