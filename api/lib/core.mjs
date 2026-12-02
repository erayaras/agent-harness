// Shared plumbing for the API job tools: hashes, atomic writes, the one-writer job lock, argument parsing,
// prices and costs, the cost ledger and the "no API credit" fallback across keys A and B.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeCost as tariffClaudeCost, claudeUsage, classifyError, openaiTextCost, openaiUsage } from '@erayaras/ai-models';
import { claudeClient, safeError } from '../keys.mjs';
import { appendRecords, measurementFile, measurementFiles, measurementMachine, readKind, withMeasurementLock, writerMode } from '../../scripts/measurements.mjs';

export const sha = (s) => createHash('sha256').update(s).digest('hex');
export const readJson = (p, d) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : d);
export function writeAtomic(p, text) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, p);
}
export const writeJson = (p, v) => writeAtomic(p, JSON.stringify(v, null, 2) + '\n');
export const fail = (line) => { console.log(line); process.exitCode = 1; };

// Git run in the repo that holds `cwd` as git itself finds it: every inherited GIT_* variable is dropped (routing
// such as a git hook's GIT_DIR, discovery controls such as GIT_CEILING_DIRECTORIES, config injection), and messages
// are in English (LC_ALL=C), so "not a git repository" can be read.
export const gitEnv = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), LC_ALL: 'C' });
export const gitRun = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv() });

// The job lock: a folder JOB/.lock holding the owner's pid. A lock left by a killed process is not removed
// automatically; the error names its pid, and the operator removes JOB/.lock after checking that the tool
// no longer runs.
let HELD = null;
export function acquire(job) {
  mkdirSync(job, { recursive: true });
  const lock = join(job, '.lock');
  try {
    mkdirSync(lock);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    // A pid file that is missing or not a positive number names no owner: nothing is said about whether it runs.
    let pid = null, alive = false;
    try { const text = readFileSync(join(lock, 'pid'), 'utf8').trim(); if (/^[1-9]\d*$/.test(text)) pid = text; } catch { /* no pid file */ }
    if (pid) { try { process.kill(Number(pid), 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; } }
    return { busy: true, pid, alive };
  }
  // The owner is published whole (a temporary, then a rename), so a stop inside the write leaves no pid file (an
  // ownerless lock), never a prefix of the pid; a write that fails removes the lock folder this call created.
  try { writeAtomic(join(lock, 'pid'), String(process.pid)); } catch (err) { rmSync(lock, { recursive: true, force: true }); throw err; }
  HELD = lock;
  return { busy: false };
}
export function release() { if (HELD) { rmSync(HELD, { recursive: true, force: true }); HELD = null; } }
export function lockJob(job, tool) {
  const r = acquire(job);
  if (!r.busy) return;
  const lock = join(job, '.lock');
  if (!r.pid) throw new Error(`${lock} names no owner (no valid pid file): another ${tool} may be starting; remove the folder if none runs`);
  throw new Error(`${lock} is held by pid ${r.pid} (${r.alive ? 'running; wait for it' : `not running; remove the folder if no ${tool} runs`})`);
}

export function parseArgs(argv, flags) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (flags.has(a)) opts[a.slice(2)] = true;
    else if (a.startsWith('--')) opts[a.slice(2)] = argv[++i];
    else opts._.push(a);
  }
  return opts;
}

export function positiveInt(value, name, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got ${value}`);
  return n;
}

// A lock on a shared output path (a target file that jobs in different folders may write), so the check that
// the target is still what the job planned against and the write happen as one step. The lock folder lives in
// the shared lock place; a busy lock makes the caller skip the file, never wait.
const PATH_LOCKS = `${process.env.HOME}/Projects/follow-ups/in-flight/locks`;
export function withPathLock(path, fn) {
  mkdirSync(PATH_LOCKS, { recursive: true });
  const lock = join(PATH_LOCKS, `api-target-${sha(path).slice(0, 16)}`);
  try { mkdirSync(lock); } catch (err) { if (err.code === 'EEXIST') return { busy: true }; throw err; }
  try { writeFileSync(join(lock, 'pid'), `${process.pid} ${path}\n`); return { busy: false, value: fn() }; }
  finally { rmSync(lock, { recursive: true, force: true }); }
}

// ---------- prices ----------
// Tariffs come from the shared catalog `@erayaras/ai-models` (exact model ids; README there): Claude standard and
// Message Batches rates with cache reads and 5-minute and 1-hour writes; OpenAI standard text rates with the
// long-context threshold. The tools send no service tier. A response is priced at the tariff of the model that
// answered it. Unpriced: a Claude response a server-side fallback served (its usage spans two models), a model id the
// catalog does not list or has no tariff for (a dated snapshot it does not name included), usage whose band the
// catalog cannot place (an OpenAI long-context rule it records as unknown), and incomplete usage.
export const CLAUDE_MODEL = 'claude-opus-5-5';
export const FABLE_MODEL = 'claude-fable-5-2';
export const OPENAI_MODEL = 'gpt-6.2-sol';

// The model that served a Claude response: the fallback model when `usage.iterations` holds a
// `fallback_message` entry (a server-side fallback ran), otherwise the response's model.
export const fallbackModel = (message) => message?.usage?.iterations?.find?.((x) => x.type === 'fallback_message')?.model ?? null;
export const servedModel = (message) => fallbackModel(message) ?? message?.model ?? null;

// Cost of one Claude response (its Messages API `usage`), or null when the catalog cannot price its model or a
// fallback served it (its usage then spans two models).
export function claudeCost(usage, model, batch = false, fallback = null) {
  if (!usage) return 0;
  if (fallback) return null;
  return tariffClaudeCost(model, claudeUsage(usage), { batch });
}
// Cost of one OpenAI text response (its Responses API `usage`), or null when the catalog cannot price it.
export function openaiCost(usage, model) {
  if (!usage) return 0;
  return openaiTextCost(model, openaiUsage(usage));
}

// ---------- cost ledger ----------
// One line per paid response, across every tool and job, so the user can read the total spend:
// machine, at, tool, job, item, step, provider, model, mode, key, input, cache_read, cache_write, output, usd, attempt.
// A tool books a response after the response is stored in its own state, by the response's attempt id; a line
// whose attempt id is already in the ledger is not written again, so an interrupted command books it on its
// next run (replay) and never twice. Read the synced ledgers when a job is replayed on another machine.
export const API_LEDGER_HEADER = 'machine\tat\ttool\tjob\titem\tstep\tprovider\tmodel\tmode\tkey\tinput\tcache_read\tcache_write\toutput\tusd\tattempt';
export function apiLedgerFiles() {
  const files = measurementFiles('api-ledger');
  // The generic TSV adapter also accepts headerless historical input. Cost readers require this header.
  const expected = Buffer.from(`${API_LEDGER_HEADER}\n`);
  const actual = Buffer.alloc(expected.length);
  for (const file of files) {
    const fd = openSync(file, 'r');
    try {
      const size = readSync(fd, actual, 0, actual.length, 0);
      if (size === 0 || (size < actual.length && actual.subarray(0, size).equals(expected.subarray(0, size)))) {
        throw new Error(`${file} ends in an incomplete line (an interrupted write); repair it, then retry`);
      }
      if (size !== expected.length || !actual.equals(expected)) throw new Error(`${file} has an invalid cost ledger header`);
    } finally {
      closeSync(fd);
    }
  }
  return files;
}

function bookedAttempts() {
  apiLedgerFiles();
  return new Set(readKind('api-ledger', { strict: true }).map(row => row.attempt_id).filter(Boolean));
}

const ledgerWriterVersion = (() => {
  try { return `sha256:${sha(readFileSync(new URL(import.meta.url)))}`; }
  catch { return 'unknown'; }
})();
// Booking reads the committed rows from each available machine file under the local file's writer lock.
// This serializes local retries and finds previous bookings after another machine's file has synced.
// Whether the ledger holds this attempt id, compared in the form ledger() writes it, under the same lock and the same
// committed-row rule: a ledger ending in an incomplete line stops it as it stops ledger().
export function ledgerHas(attempt) {
  return withMeasurementLock(measurementFile('api-ledger'), () =>
    bookedAttempts().has(String(attempt).replace(/[\t\n]/g, ' ')));
}
// rows: [{ attempt, tool, job, item, step, provider, model, mode, key, usage, usd }]; usd null means unpriced.
// Writes the rows whose attempt id the ledger does not hold yet; returns how many it wrote.
export function ledger(rows) {
  // A paid row is one with usage; each needs a usable attempt id (checked below, before anything is appended).
  const todo = rows.filter((r) => r.usage);
  if (!todo.length) return 0;
  const machine = measurementMachine();
  const file = measurementFile('api-ledger', process.env, machine);
  return withMeasurementLock(file, () => {
    const seen = bookedAttempts();
    // An id that writes as blank could never be matched again: refuse the whole call before anything is appended.
    const bad = todo.find((r) => r.attempt == null || !String(r.attempt).replace(/[\t\n]/g, ' ').trim());
    if (bad) throw new Error(`a paid ${bad.tool ?? ''} response (${bad.job ?? ''} ${bad.item ?? ''}) has no usable attempt id; repair its stored record, then book again`);
    const fresh = [];
    for (const response of todo) {
      const attempt = String(response.attempt).replace(/[\t\n]/g, ' ');
      if (seen.has(attempt)) continue;
      seen.add(attempt);
      fresh.push({ ...response, attempt });
    }
    if (!fresh.length) return 0;
    const { mode: format } = writerMode('api-ledger', machine);
    const records = [];
    for (const { attempt, tool, job, item = '', step, provider, model, mode = 'direct', key = '', usage, usd,
      job_id, session_id, started_at, ended_at, failure_class, log_ref } of fresh) {
      const claude = provider === 'anthropic';
      const d = usage.input_tokens_details || {};
      const booked_at = new Date().toISOString();
      const input_tokens = usage.input_tokens ?? 0;
      const cache_read_tokens = claude ? usage.cache_read_input_tokens || 0 : d.cached_tokens || 0;
      const cache_write_tokens = claude ? usage.cache_creation_input_tokens || 0 : d.cache_write_tokens || 0;
      const output_tokens = usage.output_tokens ?? 0;
      const amount = usd === null ? 'unpriced' : usd.toFixed(4);
      if (format === 'tsv') {
        const row = [machine, booked_at, tool, job, item, step, provider, model ?? '', mode, key ?? '',
          input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, amount, attempt];
        const header = existsSync(file) ? '' : `${API_LEDGER_HEADER}\n`;
        appendFileSync(file, header + row.map((x) => String(x).replace(/[\t\n]/g, ' ')).join('\t') + '\n');
      } else {
        records.push({
          schema_version: 1, record_id: `api-ledger:${attempt}`, record_at: booked_at,
          file_machine: machine, recording_machine: machine, executing_machine: machine,
          writer_name: 'api/lib/core.mjs', writer_version: ledgerWriterVersion, time_basis: 'observed',
          booked_at, tool, job_name: job, item: item || null, step, provider, model: model || null, mode, key_label: key || null,
          input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd: usd === null ? null : Number(amount),
          attempt_id: attempt, job_id: job_id ?? (process.env.MEASUREMENT_JOB_ID || null),
          session_id: session_id ?? (process.env.MEASUREMENT_SESSION_ID || null),
          started_at: started_at ?? null, ended_at: ended_at ?? null, failure_class: failure_class ?? null, log_ref: log_ref ?? null,
        });
      }
    }
    if (records.length) {
      if (ledgerWriterVersion === 'unknown') console.error('api-ledger: writer version unavailable');
      appendRecords('api-ledger', records, { durable: true });
    }
    return fresh.length;
  });
}

// ---------- no API credit ----------
// The shared classifier (`@erayaras/ai-models` `classifyError`) reads the error's structured fields: Anthropic answers
// a request it cannot bill with 402, `billing_error`, or 400 `invalid_request_error` whose message starts with the
// provider's low-balance sentence (a validation error that quotes it is not a credit stop); a Message Batches item
// error is read the same way. OpenAI answers with `insufficient_quota`. By default the Anthropic SDK retries none of
// these; the OpenAI SDK may retry an `insufficient_quota` 429 (its default retries) before it throws. A tool that gets
// it for a step it cannot move stops with exit 3, and the main session applies the credit route
// (`~/Projects/agent-config/claude/policy/role-main-session/reference/subagents-and-models.md` › "API first for bulk
// text work") to that step.
export class NoCreditError extends Error {
  constructor(provider) { super(`no API credit (${provider}); the main session applies the credit route to this step`); this.provider = provider; }
}
export const NO_CREDIT_EXIT = 3;
export const isClaudeNoCredit = (err) => classifyError('anthropic', err).reason === 'no_credit';
export const isOpenaiNoCredit = (err) => classifyError('openai', err).reason === 'no_credit';

// Runs fn(client, key) with the given key, then with the other key when the first has no credit.
// Returns { value, key }. Throws NoCreditError when neither key has credit.
export async function withClaudeKey(first, fn) {
  const order = first === 'B' ? ['B', 'A'] : ['A', 'B'];
  for (const key of order) {
    try { return { value: await fn(claudeClient(key), key), key }; }
    catch (err) {
      if (!isClaudeNoCredit(err)) throw err;
      console.log(`key ${key}: no API credit (${safeError(err)})`);
    }
  }
  throw new NoCreditError('anthropic');
}
