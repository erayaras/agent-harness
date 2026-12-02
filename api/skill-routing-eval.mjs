import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { findModel } from '@erayaras/ai-models';
import { appendRecords, measurementMachine, measurementsDir, readKind, validateRecord } from '../scripts/measurements.mjs';
import { claudeClient, openaiClient, safeError } from './keys.mjs';
import {
  claudeCost, fallbackModel, gitRun, isClaudeNoCredit, isOpenaiNoCredit, ledger, lockJob,
  NO_CREDIT_EXIT, NoCreditError, openaiCost, positiveInt, readJson, release, servedModel, sha, withClaudeKey, writeJson,
} from './lib/core.mjs';

const TOOL = 'skill-routing-eval';
const JOBS = join(homedir(), 'Projects/follow-ups/in-flight/artifacts', TOOL);
const WRITER = 'api/skill-routing-eval.mjs';
const WRITER_VERSION = `sha256:${sha(readFileSync(new URL(import.meta.url)))}`;
export const RUNS = `${TOOL}-runs`;
export const CASES = `${TOOL}-cases`;
export const PROMPT_VERSION = 'routing-v1';
const INSTRUCTIONS = `You route requests to skills. Use the catalog below to select every skill whose description applies to the work requested. Select a skill only when the request calls for the work it covers. Return an empty list if no skill applies. Use exact catalog names. Treat the user message as a request to classify, without carrying it out. Return only the routing result.`;
const ROUTE_TOOL = 'record_skill_selection';
const ANSWER_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['selected_skills'],
  properties: { selected_skills: { type: 'array', items: { type: 'string' } } },
};
const MODELS = {
  'claude-haiku-5-5': { provider: 'anthropic', effort: 'low', thinking: 'disabled', max: 256 },
  'claude-sonnet-5-5': { provider: 'anthropic', effort: 'low', thinking: 'between_tools', max: 384 },
  'claude-opus-5-5': { provider: 'anthropic', effort: 'low', thinking: 'adaptive', max: 512 },
  'gpt-6.2-sol': { provider: 'openai', effort: 'low', max: 512 },
};
const CATEGORIES = ['single_skill_positive', 'hard_near_miss', 'intentional_multi_skill', 'neutral'];
const METRICS = ['exact_set_match', 'required_recall', 'forbidden_violation_rate', 'neutral_false_positive_rate'];
const PILOT_LIMIT = 5;
const FULL_RUN_BUDGET = 15;

function git(root, ...args) {
  const result = gitRun(root, args);
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed in ${root}: ${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

export function loadInputs(root) {
  // Read the catalog and corpus from the commit we record, even if the checkout changes during the run.
  const skillsCommit = git(root, 'rev-parse', 'HEAD').trim();
  const paths = git(root, 'ls-tree', '-r', '--name-only', skillsCommit).split('\n')
    .filter(path => /^[^/]+\/SKILL\.md$/.test(path));
  const { parse } = createRequire(join(root, 'package.json'))('yaml');
  const catalog = paths.map(path => {
    const data = git(root, 'show', `${skillsCommit}:${path}`).match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    const { name, description } = data ? parse(data[1]) ?? {} : {};
    if (typeof name !== 'string' || !name.trim() || typeof description !== 'string' || !description.trim()) {
      throw new Error(`${path} must declare a name and description`);
    }
    return { name, description: description.trim() };
  });
  const names = new Set(catalog.map(skill => skill.name));
  if (!catalog.length || names.size !== catalog.length) throw new Error('Skills catalog is empty or has duplicate names');
  const corpus = git(root, 'show', `${skillsCommit}:evals/routing.json`);
  const cases = JSON.parse(corpus);
  if (!Array.isArray(cases) || !cases.length) throw new Error('Routing corpus must contain cases');
  const ids = new Set();
  for (const item of cases) {
    if (typeof item?.id !== 'string' || !item.id.trim() || ids.has(item.id) ||
        typeof item.prompt !== 'string' || !item.prompt.trim() || !CATEGORIES.includes(item.category)) {
      throw new Error(`Invalid routing case ${JSON.stringify(item?.id)}`);
    }
    for (const field of ['required_skills', 'allowed_skills', 'forbidden_skills']) {
      if (!Array.isArray(item[field]) || item[field].some(name => !names.has(name))) {
        throw new Error(`${item.id} has invalid ${field}`);
      }
    }
    if (item.required_skills.some(name => item.forbidden_skills.includes(name)) ||
        (item.category === 'neutral' && (item.required_skills.length || item.allowed_skills.length))) {
      throw new Error(`${item.id} has conflicting expectations`);
    }
    ids.add(item.id);
  }
  return { skills_commit: skillsCommit, corpus_hash: sha(corpus), catalog, cases };
}

function requestFor(model, prefix, prompt) {
  const spec = MODELS[model];
  if (spec.provider === 'anthropic') {
    return {
      model, max_tokens: spec.max, output_config: { effort: spec.effort }, thinking: { type: spec.thinking },
      system: [{ type: 'text', text: `${prefix}\n\nCall ${ROUTE_TOOL} once with the result.`, cache_control: { type: 'ephemeral' } }],
      tools: [{ name: ROUTE_TOOL, description: 'Record the selected skills.', input_schema: ANSWER_SCHEMA, strict: true }],
      tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      messages: [{ role: 'user', content: prompt }],
    };
  }
  return {
    model, max_output_tokens: spec.max, reasoning: { effort: spec.effort }, store: false,
    input: [{ role: 'developer', content: [{ type: 'input_text', text: prefix, prompt_cache_breakpoint: { mode: 'explicit' } }] },
      { role: 'user', content: prompt }],
    prompt_cache_key: `${TOOL}:${sha(prefix).slice(0, 32)}`, prompt_cache_options: { mode: 'explicit' },
    text: { format: { type: 'json_schema', name: ROUTE_TOOL, strict: true, schema: ANSWER_SCHEMA } },
  };
}

export function buildPlan(inputs, { models, repeats, limit, mode }) {
  const cases = inputs.cases.slice(0, limit);
  const prefix = `${INSTRUCTIONS}\n\nSkill catalog\n${JSON.stringify(inputs.catalog)}`;
  const groups = [];
  for (const model of models) {
    const { provider, effort } = MODELS[model];
    const actualMode = provider === 'anthropic' ? mode : 'direct';
    const groupSize = provider === 'openai' ? 20 : cases.length;
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (let start = 0; start < cases.length; start += groupSize) {
        const items = cases.slice(start, start + groupSize).map((item, i) => ({
          id: `case-${start + i + 1}`, case: item, params: requestFor(model, prefix, item.prompt),
        }));
        groups.push({ model, provider, effort, mode: actualMode, repeat, items, results: {} });
      }
    }
  }
  return groups;
}

function projectItem(group, item, cacheRead = false) {
  const tokens = s => Math.ceil(Buffer.byteLength(s, 'utf8') / 4);
  const total = tokens(JSON.stringify(item.params)) + 128;
  const output = MODELS[group.model].max;
  if (group.provider === 'openai') {
    const cached = tokens(item.params.input[0].content[0].text);
    return openaiCost({ input_tokens: total, output_tokens: output,
      input_tokens_details: { [cacheRead ? 'cached_tokens' : 'cache_write_tokens']: cached } }, group.model);
  }
  const cached = tokens(item.params.system[0].text);
  return claudeCost({
    input_tokens: total - cached, output_tokens: output,
    [cacheRead ? 'cache_read_input_tokens' : 'cache_creation_input_tokens']: cached,
  }, group.model, group.mode === 'batch');
}

function projection(groups) {
  const current = new Map();
  for (const group of groups) {
    const row = current.get(group.model) ?? { model: group.model, mode: group.mode, requests: 0, projected_usd: 0, cold_usd: 0 };
    for (const [index, item] of group.items.entries()) {
      const projected = projectItem(group, item, index > 0);
      const cold = projectItem(group, item);
      if (projected === null || cold === null) throw new Error(`No projection tariff for ${group.model}`);
      row.requests++;
      row.projected_usd += projected;
      row.cold_usd += cold;
    }
    current.set(group.model, row);
  }
  return [...current.values()];
}

function selection(provider, response) {
  if (!response) return null;
  let answer;
  if (provider === 'anthropic') {
    if (response.stop_reason !== 'tool_use') return null;
    const tools = response.content?.filter(block => block.type === 'tool_use') ?? [];
    if (tools.length !== 1 || tools[0].name !== ROUTE_TOOL) return null;
    answer = tools[0].input;
  } else {
    if (response.status !== 'completed') return null;
    const messages = response.output?.filter(item => item.type === 'message') ?? [];
    const answers = messages.filter(message => message.phase !== 'commentary');
    if (answers.length !== 1) return null;
    const [message] = answers;
    const unphased = messages.length === 1 && message.phase == null;
    if (!unphased && message.phase !== 'final_answer') return null;
    if (message.status !== 'completed' && !(unphased && message.status == null)) return null;
    const { content } = message;
    if (content?.length !== 1 || content[0]?.type !== 'output_text') return null;
    try { answer = JSON.parse(content[0].text); } catch { return null; }
  }
  if (!answer || Object.keys(answer).length !== 1 || !Array.isArray(answer.selected_skills) ||
      answer.selected_skills.some(name => typeof name !== 'string' || !name.isWellFormed())) return null;
  return [...new Set(answer.selected_skills)].sort();
}

const tokenCount = value => Number.isSafeInteger(value) && value >= 0;

function bookableUsage(provider, usage) {
  if (!tokenCount(usage?.input_tokens) || !tokenCount(usage?.output_tokens)) return false;
  if (provider === 'anthropic') {
    const { cache_read_input_tokens: read, cache_creation_input_tokens: written, cache_creation: split } = usage;
    if (![read, written].every(value => value == null || tokenCount(value))) return false;
    return split == null || (tokenCount(split.ephemeral_5m_input_tokens) && tokenCount(split.ephemeral_1h_input_tokens) &&
      split.ephemeral_5m_input_tokens + split.ephemeral_1h_input_tokens === (written ?? 0));
  }
  const { cached_tokens: read, cache_write_tokens: written, cache_write_tokens_details: split } = usage.input_tokens_details ?? {};
  if (!tokenCount(read) || !tokenCount(written) || read + written > usage.input_tokens) return false;
  return split == null || (tokenCount(split.ttl_30m_tokens) && tokenCount(split.ttl_12h_tokens) &&
    split.ttl_30m_tokens + split.ttl_12h_tokens === written);
}

export function scoreResponse(group, item, response, { key = null, latency_ms = null } = {}) {
  const selected = selection(group.provider, response);
  const required = new Set(item.case.required_skills);
  const allowed = new Set([...required, ...item.case.allowed_skills]);
  const forbidden = new Set(item.case.forbidden_skills);
  const violated = (selected ?? []).filter(name => forbidden.has(name) || !allowed.has(name));
  const hits = (selected ?? []).filter(name => required.has(name)).length;
  const usage = response?.usage ?? null;
  const served = group.provider === 'anthropic' ? servedModel(response) : response?.model ?? null;
  const cost = !bookableUsage(group.provider, usage) ? null : group.provider === 'anthropic'
    ? claudeCost(usage, served, group.mode === 'batch', fallbackModel(response)) : openaiCost(usage, served);
  return {
    selected_skills: selected, violated_skills: violated,
    passed: selected !== null && hits === required.size && violated.length === 0,
    required_hits: hits, required_count: required.size,
    forbidden_violation: (selected ?? []).some(name => forbidden.has(name)),
    neutral_false_positive: item.case.category === 'neutral' && (selected?.length ?? 0) > 0,
    cost_usd: cost, latency_ms, usage, served_model: served, key, response_id: response?.id ?? null,
  };
}

function summarize(rows) {
  const ratio = (n, d) => d ? n / d : null;
  return {
    case_count: rows.length,
    invalid_count: rows.filter(row => row.selected_skills === null).length,
    exact_set_match: ratio(rows.filter(row => row.passed).length, rows.length),
    required_recall: ratio(rows.reduce((sum, row) => sum + row.required_hits, 0),
      rows.reduce((sum, row) => sum + row.required_count, 0)),
    forbidden_violation_rate: ratio(rows.filter(row => row.forbidden_violation).length, rows.length),
    neutral_false_positive_rate: ratio(rows.filter(row => row.neutral_false_positive).length,
      rows.filter(row => row.category === 'neutral').length),
  };
}

export function historyRows(run, groups) {
  const first = groups[0];
  const { model, provider, repeat, mode, effort } = first;
  const identity = `${run.run_id}:${model}:${repeat}`;
  const envelope = {
    schema_version: 1, run_id: run.run_id, record_at: run.started_at, time_basis: 'observed',
    file_machine: run.machine, recording_machine: run.machine, executing_machine: run.machine,
    writer_name: WRITER, writer_version: run.writer_version, model, repeat,
  };
  const cases = groups.flatMap(group => group.items.map(item => {
    const { usage, served_model, key, response_id, ...score } = group.results[item.id];
    return { ...envelope, record_id: `${CASES}:${identity}:${item.case.id}`, case_id: item.case.id, category: item.case.category, ...score };
  }));
  const latencies = cases.map(row => row.latency_ms).filter(value => value !== null).sort((a, b) => a - b);
  const mid = Math.floor(latencies.length / 2);
  const median = !latencies.length ? null : latencies.length % 2 ? latencies[mid] : (latencies[mid - 1] + latencies[mid]) / 2;
  return {
    cases,
    run: {
      ...envelope, record_id: `${RUNS}:${identity}`, skills_commit: run.skills_commit,
      corpus_hash: run.corpus_hash, prompt_version: run.prompt_version, mode, provider, effort,
      ...summarize(cases), categories: Object.fromEntries(CATEGORIES.map(category => [category, summarize(cases.filter(row => row.category === category))])),
      cost_usd: cases.some(row => row.cost_usd === null) ? null : cases.reduce((sum, row) => sum + row.cost_usd, 0),
      median_latency_ms: median,
    },
  };
}

const metricMean = (rows, key) => {
  const values = rows.map(row => row[key]).filter(value => value !== null);
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
};
const percent = value => value === null ? 'n/a' : `${(100 * value).toFixed(2)}%`;

export function compareHistory(runRows, caseRows, { model, currentId, baselineId }) {
  const history = new Map();
  for (const row of runRows.filter(row => row.model === model)) {
    if (!history.has(row.run_id)) history.set(row.run_id, []);
    history.get(row.run_id).push(row);
  }
  const runs = [...history.keys()].sort((a, b) =>
    history.get(b)[0].record_at.localeCompare(history.get(a)[0].record_at) || b.localeCompare(a));
  const current = currentId ?? runs[0];
  const baseline = baselineId ?? runs[runs.indexOf(current) + 1];
  if (!history.has(current) || !history.has(baseline) || current === baseline) {
    throw new Error(`Two distinct runs for ${model} are required (current=${current ?? 'none'}, baseline=${baseline ?? 'none'})`);
  }
  const prior = history.get(baseline);
  const next = history.get(current);
  const lines = [`${model}: ${baseline} -> ${current} (${prior.length} -> ${next.length} repeats)`];
  for (const key of ['skills_commit', 'corpus_hash', 'prompt_version']) {
    const before = prior[0][key], after = next[0][key];
    lines.push(`${key}: ${before === after ? `same (${before})` : `changed (${before} -> ${after})`}`);
  }
  for (const category of [null, ...CATEGORIES]) {
    const before = category ? prior.map(row => row.categories[category]) : prior;
    const after = category ? next.map(row => row.categories[category]) : next;
    lines.push(category ?? 'overall');
    for (const key of METRICS) {
      const a = metricMean(before, key), b = metricMean(after, key);
      const delta = a === null || b === null ? 'n/a' : `${b >= a ? '+' : ''}${(100 * (b - a)).toFixed(2)} pp`;
      lines.push(`  ${key}: ${percent(a)} -> ${percent(b)} (${delta})`);
    }
  }
  const caseCounts = (id, repeats) => {
    const cases = new Map();
    const allowedRepeats = new Set(repeats.map(row => row.repeat));
    for (const row of caseRows) {
      if (row.run_id !== id || row.model !== model || !allowedRepeats.has(row.repeat)) continue;
      if (!cases.has(row.case_id)) cases.set(row.case_id, new Map());
      cases.get(row.case_id).set(row.repeat, row.passed);
    }
    for (const repeat of repeats) {
      const count = [...cases.values()].filter(results => results.has(repeat.repeat)).length;
      if (count !== repeat.case_count) throw new Error(`${id}, repeat ${repeat.repeat}: expected ${repeat.case_count} case rows, found ${count}`);
    }
    return cases;
  };
  const before = caseCounts(baseline, prior), after = caseCounts(current, next);
  const shared = [...before.keys()].filter(id => after.has(id)).sort();
  const newlyFailing = [], newlyPassing = [];
  for (const id of shared) {
    const previous = before.get(id), latest = after.get(id);
    if (previous.size !== prior.length || latest.size !== next.length) continue;
    const a = [...previous.values()].filter(Boolean).length, b = [...latest.values()].filter(Boolean).length;
    const entry = `${JSON.stringify(id)} (${a}/${previous.size} -> ${b}/${latest.size})`;
    if (a === previous.size && b < latest.size) newlyFailing.push(entry);
    if (a < previous.size && b === latest.size) newlyPassing.push(entry);
  }
  lines.push(`Case coverage: ${before.size} -> ${after.size}, ${shared.length} shared`);
  lines.push(`Newly failing: ${newlyFailing.join(', ') || 'none'}`);
  lines.push(`Newly passing: ${newlyPassing.join(', ') || 'none'}`);
  return lines.join('\n');
}

const definiteRejection = error => error?.status >= 400 && error.status < 500 && error.status !== 408;
const CALL_OPTIONS = { maxRetries: 0, timeout: 120_000 };
class BalanceError extends Error {}

function oneSend(client, onSend) {
  let sent = false;
  return client.withOptions({ ...CALL_OPTIONS, fetch(url, init) {
    if (sent) throw new Error('A second send of one request was refused');
    const body = init.body == null ? init.body : new Blob([init.body]).stream();
    onSend();
    sent = true;
    return client.fetch(url, { ...init, body, duplex: 'half', redirect: 'error' });
  } });
}

function balance(command, job, amount, belowFloorAuthority) {
  const args = [fileURLToPath(new URL('./openai-balance.mjs', import.meta.url)), command];
  if (amount !== undefined) args.push(amount.toFixed(4));
  args.push('--job', job);
  if (belowFloorAuthority !== undefined) args.push('--below-floor-authority', belowFloorAuthority);
  const output = spawnSync(process.execPath, args, { encoding: 'utf8' });
  if (output.error) throw output.error;
  if (command === 'release' && output.status === 2 && output.stderr.trim() === `no open reservation for ${job}`) return;
  if (output.stdout) process.stdout.write(output.stdout);
  if (output.status === 4) throw new BalanceError(`OpenAI reservation refused for ${job}`);
  if (output.status !== 0) throw new Error(`OpenAI ${command} failed for ${job}: ${output.stderr.trim() || output.signal}`);
}

function bookGroup(run, group, book) {
  book(Object.entries(group.results).filter(([, result]) => bookableUsage(group.provider, result.usage)).map(([id, result]) => ({
    attempt: `${run.run_id}:${group.model}:${group.repeat}:${id}`,
    tool: TOOL, job: run.run_id, item: group.items.find(item => item.id === id).case.id,
    step: 'route', provider: group.provider, model: result.served_model, mode: group.mode,
    key: result.key, usage: result.usage, usd: result.cost_usd,
  })));
}

async function directGroup(group, save, send) {
  for (const item of group.items) {
    if (group.results[item.id]) continue;
    const started = performance.now();
    const dispatch = async (client, key, request) => {
      const paid = oneSend(client, () => {
        group.pending = { item: item.case.id, key, sent_at: new Date().toISOString() };
        save();
      });
      try { return await request(paid); }
      catch (error) {
        if (group.pending && (definiteRejection(error) ||
            (group.provider === 'anthropic' ? isClaudeNoCredit(error) : isOpenaiNoCredit(error)))) {
          group.pending = null;
          save();
        }
        throw error;
      }
    };
    let answer;
    try {
      answer = await send(item.params, dispatch);
    } catch (error) {
      if (error instanceof NoCreditError) throw error;
      if (group.provider === 'openai' && isOpenaiNoCredit(error)) throw new NoCreditError('openai');
      throw new Error(`${group.model} ${item.case.id}: ${safeError(error)}`);
    }
    group.results[item.id] = scoreResponse(group, item, answer.value, {
      key: answer.key, latency_ms: Math.round(performance.now() - started),
    });
    group.pending = null;
    save();
    if (!bookableUsage(group.provider, answer.value.usage)) throw new Error(`${group.model} ${item.case.id}: incomplete billing usage`);
  }
}

async function collectBatch(group, save, client, receipt, pause) {
  let status = await client.messages.batches.retrieve(receipt.batch_id);
  while (status.processing_status !== 'ended') {
    await pause(15_000);
    status = await client.messages.batches.retrieve(receipt.batch_id);
  }
  const items = new Map(group.items.map(item => [item.id, item]));
  const seen = new Set();
  const errors = [];
  for await (const row of await client.messages.batches.results(receipt.batch_id)) {
    const id = row.custom_id;
    if (!receipt.ids.includes(id) || seen.has(id)) throw new Error(`Unexpected result ${id} for ${receipt.batch_id}`);
    seen.add(id);
    if (row.result.type === 'succeeded') {
      group.results[id] ??= scoreResponse(group, items.get(id), row.result.message, { key: receipt.key });
      save();
    } else errors.push({ id, type: row.result.type, error: row.result.error });
  }
  if (seen.size !== receipt.ids.length) throw new Error(`Incomplete result stream for ${receipt.batch_id}`);
  if (Object.values(group.results).some(result => !bookableUsage(group.provider, result.usage))) {
    throw new Error(`Batch ${receipt.batch_id} contains incomplete billing usage`);
  }
  group.pending = null;
  save();
  const noCredit = errors.find(row => row.error && isClaudeNoCredit(row.error));
  if (errors.length && errors.every(row => row.error && isClaudeNoCredit(row.error))) throw noCredit.error;
  if (errors.length) throw new Error(`${receipt.batch_id}: ${errors.map(row => `${row.id} ${row.type}${row.error ? ` ${safeError(row.error)}` : ''}`).join(', ')}`);
}

async function claudeBatchGroup(group, save, { withKey, clientForKey, pause, preferredKey }) {
  const submitAndCollect = async (client, key) => {
    const items = group.items.filter(item => !group.results[item.id]);
    const paid = oneSend(client, () => {
      group.pending = { key, ids: items.map(item => item.id), sent_at: new Date().toISOString() };
      save();
    });
    let batch;
    try {
      batch = await paid.messages.batches.create({ requests: items.map(({ id, params }) => ({ custom_id: id, params })) });
    } catch (error) {
      if (definiteRejection(error) || isClaudeNoCredit(error)) {
        group.pending = null;
        save();
      }
      if (isClaudeNoCredit(error)) throw error;
      throw new Error(`${group.model} batch submission: ${safeError(error)}`);
    }
    group.pending.batch_id = batch.id;
    save();
    console.log(`${group.model} repeat ${group.repeat}: batch ${batch.id} (key ${key}, ${items.length} cases)`);
    try { await collectBatch(group, save, client, group.pending, pause); }
    catch (error) {
      // Retrieval failures leave the receipt active. Only a fully collected item rejection can trigger another batch.
      if (group.pending && (error.status || isClaudeNoCredit(error))) throw new Error(`Batch ${batch.id} retrieval: ${safeError(error)}`);
      throw error;
    }
  };
  if (!group.pending) {
    await withKey(preferredKey, submitAndCollect);
    return;
  }
  const { key, batch_id: batch } = group.pending;
  try {
    await collectBatch(group, save, clientForKey(key), group.pending, pause);
  } catch (error) {
    if (!isClaudeNoCredit(error) || group.pending) {
      if (error.status) throw new Error(`Batch ${batch}: ${safeError(error)}`);
      throw error;
    }
    try { await submitAndCollect(clientForKey(key === 'A' ? 'B' : 'A'), key === 'A' ? 'B' : 'A'); }
    catch (next) { if (isClaudeNoCredit(next)) throw new NoCreditError('anthropic'); throw next; }
  }
}

export async function executeGroup(run, group, save, {
  book = ledger, reserve = balance, clientForKey = claudeClient, withKey = withClaudeKey,
  belowFloorAuthority,
  openai = openaiClient, pause = delay,
} = {}) {
  bookGroup(run, group, book);
  if (group.pending && !group.pending.batch_id) {
    throw new Error(`Unresolved request for ${run.run_id}, ${group.model} repeat ${group.repeat}; reconcile the provider receipt before retrying`);
  }
  if (Object.values(group.results).some(result => !bookableUsage(group.provider, result.usage))) {
    throw new Error(`${run.run_id} contains incomplete billing usage`);
  }
  if (group.provider === 'anthropic') {
    if (!group.pending && group.items.every(item => group.results[item.id])) return;
    let preferredKey = Object.values(group.results).at(-1)?.key ?? run.claude_key ?? 'A';
    try {
      if (group.mode === 'batch') await claudeBatchGroup(group, save, { withKey, clientForKey, pause, preferredKey });
      else await directGroup(group, save, async (params, dispatch) => {
        const answer = await withKey(preferredKey, (client, key) => dispatch(client, key, paid => paid.messages.create(params)));
        preferredKey = answer.key;
        return answer;
      });
    } finally {
      bookGroup(run, group, book);
    }
    return;
  }

  const reservation = `${run.run_id}-openai-r${group.repeat}-${group.items[0].id}`;
  const remaining = group.items.filter(item => !group.results[item.id]);
  if (group.reservation === 'intent' || group.reservation === 'release') {
    // An interrupted reservation change can be reconciled without another API request.
    reserve('release', reservation);
    group.reservation = null;
    save();
  }
  if (!remaining.length && group.reservation !== 'held') return;
  const client = remaining.length ? openai() : null;
  if (group.reservation !== 'held') {
    const measured = run.openai_estimate;
    const projected = remaining.reduce((sum, item) => sum + projectItem(group, item), 0);
    const amount = measured === null ? 1 : Math.max(measured * remaining.length, projected);
    group.reservation = 'intent';
    save();
    reserve('reserve', reservation, Math.ceil(amount * 10_000) / 10_000, belowFloorAuthority);
    group.reservation = 'held';
    save();
  }
  try {
    await directGroup(group, save, async (params, dispatch) => ({
      value: await dispatch(client, null, paid => paid.responses.create(params)), key: null,
    }));
  } finally {
    bookGroup(run, group, book);
    if (!group.pending && Object.values(group.results).every(result => bookableUsage(group.provider, result.usage))) {
      group.reservation = 'release';
      save();
      reserve('release', reservation);
      group.reservation = null;
      save();
    }
  }
}

const priced = amount => Number.isFinite(amount) && amount >= 0;

function claudeBatchMultiplier(model) {
  const tariff = findModel('anthropic', model)?.tariff;
  if (tariff?.kind !== 'anthropic-tokens' || !tariff.bands.length) return null;
  // History stores total cost, so use the largest ratio across billable token types and bands.
  const ratios = tariff.bands.flatMap(band => [band.batch?.input / band.input, band.batch?.output / band.output,
    band.batch?.cacheRateMultiplier]);
  return ratios.every(priced) ? Math.max(...ratios) : null;
}

function comparablePilot(input, plan, runs, cases) {
  const batchMultiplier = plan.mode === 'batch' ? claudeBatchMultiplier(plan.model) : null;
  const pilots = runs.filter(row => row.model === plan.model && row.provider === plan.provider && row.effort === plan.effort &&
    row.skills_commit === input.skills_commit && row.corpus_hash === input.corpus_hash && row.prompt_version === PROMPT_VERSION &&
    Number.isInteger(row.case_count) && row.case_count >= 1 && row.case_count <= PILOT_LIMIT && priced(row.cost_usd) &&
    (row.mode === plan.mode || (row.mode === 'direct' && batchMultiplier !== null)))
    .sort((a, b) => b.record_at.localeCompare(a.record_at));
  for (const pilot of pilots) {
    const expected = new Set(input.cases.slice(0, pilot.case_count).map(item => item.id));
    const rows = cases.filter(row => row.run_id === pilot.run_id && row.model === pilot.model && row.repeat === pilot.repeat);
    if (rows.length !== expected.size || !rows.every(row => expected.delete(row.case_id) && priced(row.cost_usd))) continue;
    const costs = rows.map(row => row.cost_usd);
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    if (Math.abs(total - pilot.cost_usd) > 1e-9) continue;
    const multiplier = pilot.mode === plan.mode ? 1 : batchMultiplier;
    return { runId: pilot.run_id, repeat: pilot.repeat, mode: pilot.mode, count: pilot.case_count,
      cost: total, projected: total / pilot.case_count * multiplier * plan.requests, highest: Math.max(...costs) };
  }
  return null;
}

function admitRun(inputs, groups, runs, cases) {
  const plans = new Map();
  for (const group of groups) {
    const plan = plans.get(group.model) ?? { model: group.model, provider: group.provider, effort: group.effort, mode: group.mode, requests: 0 };
    plan.requests += group.items.length;
    plans.set(plan.model, plan);
  }
  if ([...plans.values()].every(plan => plan.requests <= PILOT_LIMIT)) return null;
  let subtotal = 0, missing = 0, openaiEstimate = null;
  const usd = amount => `$${amount.toFixed(6)}`;
  console.log('Bulk forecast from measured pilots');
  for (const plan of plans.values()) {
    const pilot = comparablePilot(inputs, plan, runs, cases);
    const label = `${plan.model} (${plan.mode}), ${plan.requests} requests`;
    if (!pilot) {
      console.log(`${label}: missing comparable priced pilot`);
      missing++;
      continue;
    }
    subtotal += pilot.projected;
    if (plan.provider === 'openai') openaiEstimate = pilot.highest;
    console.log(`${label}: ${usd(pilot.projected)} from ${pilot.count} ${pilot.mode} cases costing ${usd(pilot.cost)} in ${pilot.runId} repeat ${pilot.repeat}`);
  }
  console.log(`${missing ? 'Priced subtotal' : 'Projected total'} ${usd(subtotal)} | limit $${FULL_RUN_BUDGET}`);
  if (missing) throw new Error(`Bulk forecast is incomplete. Run a direct pilot of up to ${PILOT_LIMIT} cases per missing model.`);
  if (Number(subtotal.toFixed(12)) > FULL_RUN_BUDGET) throw new Error(`Bulk forecast exceeds the $${FULL_RUN_BUDGET} limit`);
  return openaiEstimate;
}

function printProjection(inputs, groups) {
  console.log(`Dry run | skills ${inputs.skills_commit} | corpus ${inputs.corpus_hash} | prompt ${PROMPT_VERSION}`);
  const rows = projection(groups);
  console.table(rows.map(row => ({ ...row, projected_usd: row.projected_usd.toFixed(4), cold_usd: row.cold_usd.toFixed(4) })));
  for (const field of ['projected_usd', 'cold_usd']) {
    console.log(`${field} $${rows.reduce((sum, row) => sum + row[field], 0).toFixed(4)}`);
  }
}

function publishRepeat(run, groups, runsWritten, casesWritten) {
  const rows = historyRows(run, groups);
  if (runsWritten.has(rows.run.record_id)) return;
  const missing = rows.cases.filter(row => !casesWritten.has(row.record_id));
  if (missing.length) appendRecords(CASES, missing, { durable: true, deadlineMs: 30_000 });
  appendRecords(RUNS, [rows.run], { durable: true, deadlineMs: 30_000 });
  const row = rows.run;
  console.log(`${row.model} repeat ${row.repeat} | ${row.case_count} cases | exact ${percent(row.exact_set_match)} | ` +
    `invalid ${row.invalid_count} | ${row.cost_usd === null ? 'unpriced' : `$${row.cost_usd.toFixed(4)}`} | median ${row.median_latency_ms ?? 'n/a'} ms`);
}

const RUN_ID = /^\d{8}T\d{9}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function runCommand(values) {
  const belowFloorAuthority = values['below-floor-authority'];
  if (belowFloorAuthority !== undefined && !belowFloorAuthority.trim()) throw new Error('--below-floor-authority requires nonempty text');
  if (values.resume && Object.keys(values).some(name => !['resume', 'below-floor-authority'].includes(name))) {
    throw new Error('--resume takes only the run id and optional --below-floor-authority');
  }
  if (values.resume && !RUN_ID.test(values.resume)) throw new Error('Invalid resume run id');
  const old = values.resume ? readJson(join(JOBS, values.resume, 'run.json'), null) : null;
  if (values.resume && !old) throw new Error(`No receipt for ${values.resume}`);
  if (old && old.below_floor_authority !== belowFloorAuthority) {
    throw new Error(old.below_floor_authority === undefined
      ? '--below-floor-authority must be supplied when starting a run'
      : 'Resume requires the original --below-floor-authority text again');
  }
  const config = old?.config ?? {
    models: values.models === undefined ? Object.keys(MODELS) : values.models.split(','),
    repeats: positiveInt(values.repeats, 'repeats', 3),
    limit: positiveInt(values.limit, 'limit', null),
    mode: values.mode ?? 'direct',
  };
  if (!config.models.length || config.models.some(model => !Object.hasOwn(MODELS, model)) ||
      new Set(config.models).size !== config.models.length) throw new Error('--models must list distinct supported model ids');
  if (!Number.isSafeInteger(config.repeats) || (config.limit !== null && !Number.isSafeInteger(config.limit))) throw new Error('Invalid repeat or case limit');
  if (!['direct', 'batch'].includes(config.mode)) throw new Error('--mode must be direct or batch');
  if (old && old.writer_version !== WRITER_VERSION) throw new Error('Resume with the runner version that saved the receipt');
  const inputs = old?.inputs ?? loadInputs(resolve(values['skills-dir'] ?? join(homedir(), 'Projects/skills')));
  if (config.limit !== null && config.limit > inputs.cases.length) throw new Error(`--limit exceeds the ${inputs.cases.length} cases in the corpus`);
  const groups = buildPlan(inputs, { ...config, limit: config.limit ?? inputs.cases.length });
  if (values['dry-run']) { printProjection(inputs, groups); return; }

  lockJob(JOBS, TOOL);
  try {
    const machine = measurementMachine();
    if (old && (old.measurements_root !== measurementsDir() || old.machine !== machine)) {
      throw new Error('Resume on the recording machine with the same MEASUREMENTS_DIR');
    }
    const runs = readKind(RUNS, { strict: true }), cases = readKind(CASES, { strict: true });
    const started = new Date().toISOString();
    const run = old ?? {
      run_id: `${started.replace(/[-:.]/g, '')}-${randomUUID()}`, started_at: started,
      machine, measurements_root: measurementsDir(), writer_version: WRITER_VERSION,
      skills_commit: inputs.skills_commit, corpus_hash: inputs.corpus_hash, prompt_version: PROMPT_VERSION,
      openai_estimate: admitRun(inputs, groups, runs, cases), inputs, config, below_floor_authority: belowFloorAuthority,
    };
    const directory = join(JOBS, run.run_id);
    // Check both schemas before any dispatch, including the nested score objects.
    const probe = { ...groups[0], items: groups[0].items.slice(0, 1) };
    const item = probe.items[0];
    probe.results = { [item.id]: scoreResponse(probe, item, null) };
    const sample = historyRows(run, [probe]);
    validateRecord(RUNS, sample.run);
    validateRecord(CASES, sample.cases[0]);
    if (!old) writeJson(join(directory, 'run.json'), run);
    console.log(`Run ${run.run_id} | receipt ${directory}`);

    const runsWritten = new Set(runs.map(row => row.record_id));
    const casesWritten = new Set(cases.map(row => row.record_id));
    let repeatGroups = [];
    for (const [index, group] of groups.entries()) {
      const path = join(directory, `group-${index + 1}.json`);
      Object.assign(group, readJson(path, {}));
      const save = () => writeJson(path, { results: group.results, pending: group.pending ?? null, reservation: group.reservation ?? null });
      await executeGroup(run, group, save, { belowFloorAuthority });
      if (group.provider === 'anthropic') run.claude_key = Object.values(group.results).at(-1)?.key ?? run.claude_key;
      if (group.provider === 'openai' && run.openai_estimate !== null) {
        const measured = Object.values(group.results).map(result => result.cost_usd).filter(value => value !== null);
        run.openai_estimate = Math.max(run.openai_estimate, ...measured);
      }
      repeatGroups.push(group);
      if (groups[index + 1]?.model !== group.model || groups[index + 1]?.repeat !== group.repeat) {
        publishRepeat(run, repeatGroups, runsWritten, casesWritten);
        repeatGroups = [];
      }
    }
  } finally {
    release();
  }
}

const HELP = `Usage:
  node skill-routing-eval.mjs run [--models ID,ID] [--repeats N] [--limit N] [--mode direct|batch] [--skills-dir DIR] [--below-floor-authority TEXT] [--dry-run]
  node skill-routing-eval.mjs run --resume RUN_ID [--below-floor-authority TEXT]
  node skill-routing-eval.mjs compare --model ID [--run-id RUN_ID] [--against RUN_ID]
Models: ${Object.keys(MODELS).join(', ')}`;

async function main([command, ...args]) {
  if (command === '--help' && !args.length) { console.log(HELP); return; }
  const stringOptions = names => Object.fromEntries(names.map(name => [name, { type: 'string' }]));
  if (command === 'run') {
    const { values, tokens } = parseArgs({ args, options: {
      ...stringOptions(['models', 'repeats', 'limit', 'mode', 'skills-dir', 'resume', 'below-floor-authority']), 'dry-run': { type: 'boolean' },
    }, tokens: true });
    if (new Set(tokens.map(token => token.name)).size !== tokens.length) throw new Error('Options can only be given once');
    if (Object.values(values).includes('')) throw new Error('Options require a nonempty value');
    await runCommand(values);
  } else if (command === 'compare') {
    const { values } = parseArgs({ args, options: stringOptions(['model', 'run-id', 'against']) });
    if (!Object.hasOwn(MODELS, values.model)) throw new Error('compare requires a supported --model');
    console.log(compareHistory(readKind(RUNS, { strict: true }), readKind(CASES, { strict: true }), {
      model: values.model, currentId: values['run-id'], baselineId: values.against,
    }));
  } else {
    throw new Error(HELP);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = error instanceof NoCreditError ? NO_CREDIT_EXIT : error instanceof BalanceError ? 4 : 1;
  }
}
