import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { validateRecord } from '../scripts/measurements.mjs';
import { buildPlan, CASES, compareHistory, executeGroup, historyRows, RUNS, scoreResponse } from './skill-routing-eval.mjs';

// Two tests load the real skill catalog and eval corpus from the skills repository (a separate, private repo).
const noSkillsRepo = existsSync(join(process.env.SKILL_ROUTING_TEST_SKILLS_DIR ?? `${process.env.HOME}/Projects/skills`, '.git'))
  ? false : 'needs the skills repository with the eval corpus (set SKILL_ROUTING_TEST_SKILLS_DIR)';

const CLAUDE = 'claude-sonnet-5-5';
const OPENAI = 'gpt-6.2-sol';
const TOOL = 'record_skill_selection';
const corpus = [
  { id: 'positive', category: 'single_skill_positive', required_skills: ['alpha'], allowed_skills: ['beta'], forbidden_skills: [] },
  { id: 'near-miss', category: 'hard_near_miss', required_skills: ['alpha'], allowed_skills: ['beta'], forbidden_skills: ['beta'] },
  { id: 'multi', category: 'intentional_multi_skill', required_skills: ['alpha', 'beta'], allowed_skills: [], forbidden_skills: [] },
  { id: 'neutral', category: 'neutral', required_skills: [], allowed_skills: [], forbidden_skills: [] },
].map(item => ({ ...item, prompt: `Prompt for ${item.id}` }));
const inputs = { cases: corpus, catalog: [{ name: 'alpha', description: 'Alpha work' }, { name: 'beta', description: 'Beta work' }] };
const context = {
  run_id: 'before', started_at: '2026-12-01T10:00:00.000Z', machine: 'mini',
  skills_commit: 'a'.repeat(40), corpus_hash: 'b'.repeat(64),
  prompt_version: 'fixture-before', writer_version: 'test', openai_estimate: null,
};

function group(model = CLAUDE, mode = 'direct', cases = corpus) {
  return buildPlan({ ...inputs, cases }, { models: [model], repeats: 1, limit: cases.length, mode })[0];
}

function claude(selected, model = CLAUDE) {
  return { model, stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 10 }, content: [
    { type: 'thinking', thinking: '' }, { type: 'tool_use', name: TOOL, input: { selected_skills: selected } },
  ] };
}

function openai(selected) {
  return { id: 'resp_fixture', model: OPENAI, status: 'completed', usage: {
    input_tokens: 10, output_tokens: 10, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  }, output: [
    { type: 'reasoning' }, { type: 'message', status: 'completed', content: [{ type: 'output_text', text: JSON.stringify({ selected_skills: selected }) }] },
  ] };
}

function openaiClientFor(fetch) {
  return new OpenAI({ apiKey: 'offline-fixture', baseURL: 'https://offline.invalid/v1', fetch });
}

const jsonResponse = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

function history(run, selections) {
  const plan = group();
  for (const [index, item] of plan.items.entries()) {
    plan.results[item.id] = scoreResponse(plan, item, claude(selections[index]), { latency_ms: (index + 1) * 10 });
  }
  return historyRows(run, [plan]);
}

test('scores allowed, required, forbidden and neutral selections in every category', () => {
  const { run, cases } = history(context, [['beta', 'alpha', 'alpha'], ['alpha', 'beta'], ['alpha'], ['beta']]);
  assert.deepEqual(cases.map(row => row.passed), [true, false, false, false]);
  assert.deepEqual(cases[0].selected_skills, ['alpha', 'beta']);
  assert.deepEqual(cases[1].violated_skills, ['beta']);
  assert.equal(run.exact_set_match, 1 / 4);
  assert.equal(run.required_recall, 3 / 4);
  assert.equal(run.forbidden_violation_rate, 1 / 4);
  assert.equal(run.neutral_false_positive_rate, 1);
  assert.deepEqual(run.categories, {
    single_skill_positive: { case_count: 1, invalid_count: 0, exact_set_match: 1, required_recall: 1, forbidden_violation_rate: 0, neutral_false_positive_rate: null },
    hard_near_miss: { case_count: 1, invalid_count: 0, exact_set_match: 0, required_recall: 1, forbidden_violation_rate: 1, neutral_false_positive_rate: null },
    intentional_multi_skill: { case_count: 1, invalid_count: 0, exact_set_match: 0, required_recall: 1 / 2, forbidden_violation_rate: 0, neutral_false_positive_rate: null },
    neutral: { case_count: 1, invalid_count: 0, exact_set_match: 0, required_recall: null, forbidden_violation_rate: 0, neutral_false_positive_rate: 1 },
  });
});

test('a name outside the catalog is a valid answer with a wrong selection', () => {
  const plan = group(OPENAI);
  const row = scoreResponse(plan, plan.items[0], openai(['alpha', 'made-up']));
  assert.deepEqual(row.selected_skills, ['alpha', 'made-up']);
  assert.deepEqual(row.violated_skills, ['made-up']);
  assert.equal(row.passed, false);
  assert.equal(row.forbidden_violation, false);
  assert.equal(row.required_hits, 1);
});

test('invalid answers fail on neutral cases and are distinct from an empty selection', () => {
  const plan = group(OPENAI);
  const neutral = plan.items[3];
  const invalid = openai([]);
  invalid.output[1].content[0].text = '{invalid';
  plan.items = [neutral];
  plan.results[neutral.id] = scoreResponse(plan, neutral, invalid);
  const { run, cases } = historyRows(context, [plan]);
  assert.equal(cases[0].selected_skills, null);
  assert.equal(cases[0].passed, false);
  assert.equal(run.invalid_count, 1);
  assert.equal(run.neutral_false_positive_rate, 0);
  assert.equal(scoreResponse(plan, neutral, openai([])).passed, true);
});

test('the measurement writer accepts run and case rows including an invalid result', () => {
  const { run, cases } = history(context, [['alpha'], null, ['alpha', 'beta'], []]);
  assert.equal(run.median_latency_ms, 25);
  assert.equal(run.case_count, 4);
  assert.equal(run.invalid_count, 1);
  assert.equal(run.skills_commit, context.skills_commit);
  assert.equal(cases[1].selected_skills, null);
  validateRecord(RUNS, run);
  for (const row of cases) validateRecord(CASES, row);
});

test('compare reports deltas, changed input identities, and case transitions across repeats', () => {
  const before = history(context, [['alpha'], ['alpha', 'beta'], ['alpha'], []]);
  const later = { ...context, run_id: 'after', started_at: '2026-12-02T10:00:00.000Z', skills_commit: 'c'.repeat(40), prompt_version: 'fixture-after' };
  const after = history(later, [['alpha'], ['alpha'], ['alpha', 'beta'], []]);
  const another = history(later, [[], ['alpha'], ['alpha', 'beta'], []]);
  another.run.repeat = 2;
  for (const row of another.cases) row.repeat = 2;
  const checks = { model: CLAUDE };
  const runs = [before.run, another.run, after.run];
  const cases = [...before.cases, ...another.cases, ...after.cases];
  const report = compareHistory(runs, cases, checks);
  assert.match(report, /before -> after \(1 -> 2 repeats\)/);
  assert.match(report, /skills_commit: changed/);
  assert.match(report, /corpus_hash: same/);
  assert.match(report, /prompt_version: changed \(fixture-before -> fixture-after\)/);
  assert.match(report, /exact_set_match: 50.00% -> 87.50% \(\+37.50 pp\)/);
  assert.match(report, /Newly failing: "positive" \(1\/1 -> 1\/2\)/);
  assert.match(report, /Newly passing: "multi" \(0\/1 -> 2\/2\), "near-miss" \(0\/1 -> 2\/2\)/);
  assert.equal(compareHistory(runs, cases, { ...checks, baselineId: 'before' }), report);
});

test('OpenAI keeps the group reservation and refuses to resend a request with lost outcome', async () => {
  const plan = group(OPENAI, 'batch', corpus.slice(0, 2));
  const lifecycle = [];
  let calls = 0;
  const deps = {
    reserve: (command, _job, amount) => lifecycle.push([command, amount]),
    book: rows => lifecycle.push(['book', rows.map(row => row.attempt)]),
    openai: () => openaiClientFor(async () => {
      if (++calls === 1) return jsonResponse(openai(['alpha']));
      throw new Error('connection lost');
    }),
  };
  const save = () => { lifecycle.push(['save', plan.pending?.item]); };
  await assert.rejects(executeGroup(context, plan, save, deps), /gpt-6.2-sol near-miss/);
  assert.equal(plan.mode, 'direct');
  assert.equal(plan.reservation, 'held');
  assert.deepEqual(lifecycle.filter(([action]) => action === 'reserve'), [['reserve', 1]]);
  assert.deepEqual(lifecycle.filter(([action]) => action === 'release'), []);
  assert.deepEqual(lifecycle.at(-1), ['book', ['before:gpt-6.2-sol:1:case-1']]);
  await assert.rejects(executeGroup(context, plan, save, deps), /Unresolved request/);
  assert.equal(calls, 2);
});

test('OpenAI pilot and bulk groups forward the authority only when reserving', async () => {
  const belowFloorAuthority = 'Approved for this run';
  for (const openai_estimate of [null, 0.5]) {
    const plan = group(OPENAI, 'direct', corpus.slice(0, 1));
    const calls = [];
    await executeGroup({ ...context, openai_estimate }, plan, () => {}, {
      belowFloorAuthority,
      reserve: (...args) => calls.push(args),
      book: () => {},
      openai: () => openaiClientFor(async () => jsonResponse(openai(['alpha']))),
    });
    assert.deepEqual(calls, [
      ['reserve', 'before-openai-r1-case-1', openai_estimate ?? 1, belowFloorAuthority],
      ['release', 'before-openai-r1-case-1'],
    ]);
  }
});

test('run records authority and resume requires it again before calling the balance CLI', { skip: noSkillsRepo }, t => {
  const probe = `
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
const shared = new URL('./api/lib/core.mjs', import.meta.url);
const actual = await import(shared.href);
const runner = new URL('./api/skill-routing-eval.mjs', import.meta.url);
const [phase, skills, authority, inputsJson] = process.argv.slice(1);
const unexpected = () => { throw new Error('OFFLINE DISPATCH BOUNDARY'); };
const run_id = '20261201T100000000Z-00000000-0000-0000-0000-000000000000';
const receipt = { run_id, machine: 'mini', measurements_root: '/offline',
  inputs: JSON.parse(inputsJson), openai_estimate: null, below_floor_authority: authority,
  writer_version: 'sha256:' + actual.sha(readFileSync(runner)),
  config: { models: ['gpt-6.2-sol'], limit: 1, repeats: 1, mode: 'direct' } };
mock.module('./scripts/measurements.mjs', { namedExports: {
  appendRecords: unexpected, measurementMachine: () => 'mini', measurementsDir: () => '/offline',
  readKind: () => [], validateRecord: () => {},
} });
mock.module('./api/keys.mjs', { namedExports: { claudeClient: unexpected,
  openaiClient: () => ({ responses: { create: unexpected } }), safeError: err => err.message,
} });
mock.module(shared.href, { namedExports: { ...actual, lockJob: () => {}, release: () => {},
  readJson: (path, fallback) => path.endsWith('/run.json') ? receipt : fallback,
  writeJson: (path, data) => { if (path.endsWith('/run.json')) console.log('authority ' + JSON.stringify(data.below_floor_authority)); },
  ledger: rows => { if (rows.length) unexpected(); }, withClaudeKey: unexpected,
} });
mock.module('node:child_process', { namedExports: { spawnSync: (_node, args) => {
  console.log('balance ' + JSON.stringify(args.slice(1)));
  return { status: 4, stderr: '', stdout: '' };
} } });
const options = phase === 'new' ? ['--skills-dir', skills, '--models', 'gpt-6.2-sol', '--limit', '1'] : ['--resume', run_id];
if (phase !== 'missing') options.push('--below-floor-authority', phase === 'mismatch' ? 'Different text' : authority);
process.argv = ['node', runner.pathname, 'run', ...options];
await import(runner.href);
`;
  const skills = process.env.SKILL_ROUTING_TEST_SKILLS_DIR ?? `${process.env.HOME}/Projects/skills`;
  const authority = 'Approved for this run';
  const scratch = mkdtempSync(join(tmpdir(), 'routing-authority-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  for (const phase of ['new', 'resume', 'missing', 'mismatch']) {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', probe, phase, skills, authority, JSON.stringify(inputs)], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8',
      env: { ...process.env, OPENAI_BALANCE_FILE: join(scratch, 'openai-balance.tsv') },
    });
    if (phase === 'missing' || phase === 'mismatch') {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /--below-floor-authority/);
      assert.doesNotMatch(result.stdout, /^balance /m);
    } else {
      assert.equal(result.status, 4, `${phase}\n${result.stdout}${result.stderr}`);
      const argv = JSON.parse(result.stdout.split('\n').find(line => line.startsWith('balance ')).slice(8));
      assert.deepEqual(argv.slice(-2), ['--below-floor-authority', authority]);
      if (phase === 'new') assert.ok(result.stdout.includes('authority ' + JSON.stringify(authority)));
    }
  }
});

test('Claude collects a saved batch on its submitting key and books the result without resubmission', async () => {
  const plan = group(CLAUDE, 'batch', corpus.slice(0, 1));
  plan.pending = { batch_id: 'batch-123', key: 'B', ids: ['case-1'] };
  const requested = [], booked = [];
  const deps = {
    withKey: () => assert.fail('Existing batch must be collected without submitting'),
    clientForKey: key => ({ messages: { batches: {
      retrieve: async id => { requested.push([key, id]); return { processing_status: 'ended' }; },
      results: async function* () { yield { custom_id: 'case-1', result: { type: 'succeeded', message: claude(['alpha']) } }; },
    } } }),
    book: rows => booked.push(...rows),
  };
  await executeGroup(context, plan, () => {}, deps);
  assert.deepEqual(requested, [['B', 'batch-123']]);
  assert.equal(plan.pending, null);
  assert.equal(plan.results['case-1'].passed, true);
  assert.equal(plan.results['case-1'].latency_ms, null);
  assert.equal(booked.length, 1);
  assert.equal(booked[0].key, 'B');
  assert.equal(booked[0].mode, 'batch');
});

test('OpenAI scores only an unambiguous completed final answer', () => {
  const plan = group(OPENAI);
  const response = openai(['alpha']);
  const final = { ...response.output[1], phase: 'final_answer' };
  const commentary = { ...openai(['wrong']).output[1], phase: 'commentary' };
  const score = (...output) => scoreResponse(plan, plan.items[0], { ...response, output });
  assert.deepEqual(score(commentary, final).selected_skills, ['alpha']);
  assert.equal(score(response.output[1]).passed, true);
  for (const output of [
    [commentary], [commentary, response.output[1]], [final, final], [final, response.output[1]],
    [{ ...final, status: 'incomplete' }], [{ ...final, content: [{ type: 'refusal', refusal: 'No' }] }],
  ]) assert.equal(score(...output).selected_skills, null);
});

test('an incomplete OpenAI usage receipt stops dispatch and stays outside the ledger', async () => {
  for (const usage of [{}, { input_tokens: 10, output_tokens: 2 }, {
    input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 7, cache_write_tokens: 4 },
  }]) {
    const plan = group(OPENAI);
    const actions = [], booked = [];
    let calls = 0;
    let receipt;
    const deps = {
      book: rows => booked.push(...rows), reserve: action => actions.push(action),
      openai: () => openaiClientFor(async () => {
        calls++;
        return jsonResponse(calls === 1 ? openai(['alpha']) : { ...openai(['alpha']), usage });
      }),
    };
    const save = () => { receipt = structuredClone(plan.results); };
    await assert.rejects(executeGroup(context, plan, save, deps), /incomplete billing usage/);
    assert.equal(calls, 2);
    assert.deepEqual(receipt['case-2'].usage, usage);
    assert.deepEqual(booked.map(row => row.item), ['positive']);
    assert.deepEqual(actions, ['reserve']);
    assert.equal(plan.reservation, 'held');
    await assert.rejects(executeGroup(context, plan, save, deps), /incomplete billing usage/);
    assert.equal(calls, 2);
    assert.deepEqual(actions, ['reserve']);
  }
});

test('an already collected Claude batch only replays its ledger booking', async () => {
  const plan = group(CLAUDE, 'batch', corpus.slice(0, 1));
  const [item] = plan.items;
  plan.results[item.id] = scoreResponse(plan, item, claude(['alpha']), { key: 'B' });
  const bookings = [];
  await executeGroup(context, plan, () => assert.fail('settled batch receipt changed'), {
    book: rows => bookings.push(...rows), withKey: () => assert.fail('settled batch attempted submission'),
  });
  assert.deepEqual(bookings.map(row => row.item), ['positive']);
  assert.equal(historyRows(context, [plan]).run.case_count, 1);
});

test('the three paid create paths send only one POST on 307 or 421', async t => {
  for (const [model, mode, path] of [[OPENAI, 'direct', '/v1/responses'], [CLAUDE, 'direct', '/v1/messages'], [CLAUDE, 'batch', '/v1/messages/batches']]) {
    for (const status of [307, 421]) {
      await t.test(`${model} ${mode} after HTTP ${status}`, async () => {
        const posts = [];
        const dispatcher = { dispatch(options, handler) {
          posts.push([options.method, options.path]);
          queueMicrotask(() => {
            handler.onConnect(() => {});
            if (posts.length === 1) {
              handler.onHeaders(status, status === 307 ? [Buffer.from('location'), Buffer.from('/redirected')] : [], () => {}, 'fixture');
            } else {
              handler.onHeaders(500, [], () => {}, 'unexpected replay');
            }
            handler.onComplete([]);
          });
          return true;
        } };
        const fetch = (url, options) => globalThis.fetch(url, { ...options, dispatcher });
        const client = model === OPENAI ? openaiClientFor(fetch)
          : new Anthropic({ apiKey: 'offline-fixture', baseURL: 'https://offline.invalid', fetch });
        const plan = group(model, mode, corpus.slice(0, 1));
        const deps = { book: () => {}, reserve: () => {}, openai: () => client,
          withKey: async (key, fn) => ({ value: await fn(client, key), key }) };
        await assert.rejects(executeGroup(context, plan, () => {}, deps));
        assert.deepEqual(posts, [['POST', path]], `${model} ${mode} after HTTP ${status}`);
        if (status === 307) assert.ok(plan.pending, `${model} ${mode} lost its unresolved receipt`);
      });
    }
  }
});

test('bulk admission uses comparable pilot costs for every planned model before dispatch', { skip: noSkillsRepo }, () => {
  const probe = `
import { mock } from 'node:test';
const shared = new URL('./api/lib/core.mjs', import.meta.url);
const actual = await import(shared.href);
const runner = new URL('./api/skill-routing-eval.mjs', import.meta.url);
const { loadInputs, PROMPT_VERSION } = await import(runner.href + '?inputs');
const skills = process.argv[1];
const fixture = process.argv[2];
const inputs = loadInputs(skills);
const models = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'gpt-6.2-sol'];
const caseCost = (fixture === 'affordable' ? 4.11 : 8.22) / (3 * inputs.cases.length);
const runs = models.map(model => ({ run_id: 'pilot', repeat: 1, model, mode: 'direct', effort: 'low',
  provider: model.startsWith('claude') ? 'anthropic' : 'openai', skills_commit: inputs.skills_commit,
  corpus_hash: inputs.corpus_hash, prompt_version: PROMPT_VERSION, record_at: '2026-12-01T10:00:00.000Z',
  case_count: 5, cost_usd: 5 * caseCost }));
const cases = runs.flatMap(row => inputs.cases.slice(0, 5).map(item => ({ ...row, case_id: item.id, cost_usd: caseCost })));
if (fixture === 'missing') runs[2].skills_commit = 'd'.repeat(40);
if (fixture === 'incomplete') cases.at(-1).cost_usd = null;
const unexpected = () => { throw new Error('OFFLINE DISPATCH BOUNDARY'); };
mock.module('./scripts/measurements.mjs', { namedExports: {
  appendRecords: unexpected, measurementMachine: () => 'mini', measurementsDir: () => '/offline',
  readKind: kind => kind.endsWith('-runs') ? runs : cases, validateRecord: () => {},
} });
mock.module('./api/keys.mjs', { namedExports: { claudeClient: unexpected, openaiClient: unexpected, safeError: err => err.message } });
mock.module(shared.href, { namedExports: { ...actual, lockJob: () => {}, release: () => {},
  readJson: (_path, fallback) => fallback, writeJson: () => {}, ledger: () => {}, withClaudeKey: unexpected,
} });
process.argv = ['node', runner.pathname, 'run', '--skills-dir', skills, '--mode', fixture === 'over' ? 'direct' : 'batch'];
await import(runner.href);
`;
  const skills = process.env.SKILL_ROUTING_TEST_SKILLS_DIR ?? `${process.env.HOME}/Projects/skills`;
  const check = fixture => {
    const result = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--input-type=module', '-e', probe, skills, fixture], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8',
    });
    assert.equal(result.status, 1, result.stderr);
    return result.stdout + result.stderr;
  };
  for (const [fixture, expected] of [
    ['over', /\$32\.88[\s\S]*exceeds the \$15 limit/],
    ['missing', /claude-opus-5-5 \(batch\)[^\n]*missing comparable priced pilot/],
    ['incomplete', /gpt-6\.2-sol \(direct\)[^\n]*missing comparable priced pilot/],
  ]) {
    const output = check(fixture);
    assert.match(output, expected);
    assert.doesNotMatch(output, /OFFLINE DISPATCH BOUNDARY/);
  }
  const affordable = check('affordable');
  assert.match(affordable, /claude-opus-5-5 \(batch\)[^\n]*\$2\.055/);
  assert.match(affordable, /gpt-6\.2-sol \(direct\)[^\n]*\$4\.11/);
  assert.match(affordable, /\$10\.275[\s\S]*OFFLINE DISPATCH BOUNDARY/);
});
