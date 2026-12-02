import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendRecord, measurementHost, readKind } from '../../scripts/measurements.mjs';
import { API_LEDGER_HEADER, ledger, ledgerHas } from './core.mjs';
import { PROVIDERS, run } from './balance.mjs';

const KIND = 'api-ledger';
const since = '2026-11-14T10:00:00.000Z';
const until = '2026-11-14T11:00:00.000Z';
const booking = (attempt, usd = null, key = 'B') => ({
  attempt, usd, tool: 'fixture', job: 'job', item: 'file', step: 'request', provider: 'anthropic',
  model: 'claude-fallback', mode: 'batch', key, usage: { input_tokens: 2, output_tokens: 1 },
});

function fixture(t, format) {
  const dir = mkdtempSync(join(tmpdir(), 'api-ledger-'));
  const root = realpathSync(dir);
  const ioState = `${root}-state`;
  mkdirSync(join(root, 'schemas'));
  const schema = `${KIND}.schema.json`;
  copyFileSync(join(process.env.MEASUREMENTS_TEST_SCHEMAS ?? join(homedir(), 'Projects/measurements/schemas'), schema), join(root, 'schemas', schema));
  writeFileSync(join(root, 'machines.json'), JSON.stringify({ [measurementHost()]: 'mbp' }));
  const env = { MEASUREMENTS_DIR: root, MEASUREMENTS_IO_STATE: ioState, MEASUREMENT_JOB_ID: 'fixture-job', MEASUREMENT_SESSION_ID: 'fixture-session' };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const exit = process.exitCode;
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = exit;
    for (const path of [root, ioState]) rmSync(path, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date'], now: new Date(since) });
  const markerDir = join(ioState, createHash('sha256').update(root).digest('hex'), 'markers', KIND);
  const marker = join(markerDir, 'mbp.json');
  const switchWriter = () => {
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(marker, JSON.stringify({ mode: 'jsonl', writer_generation: 1, switched_at: since, legacy: null }));
  };
  if (format === 'jsonl-only') switchWriter();
  const log = t.mock.method(console, 'log', () => {}), error = t.mock.method(console, 'error', () => {});
  const balance = { ...PROVIDERS.claude, file: join(root, 'balance.tsv') };
  writeFileSync(balance.file, `at\tusd\tsource\tstate\tnote\n${since}\t100.00\tpage\tinitial\t\n`);
  return { root, log, error, marker, switchWriter, balance, tsv: join(root, KIND, 'mbp.tsv'), rows: () => readKind(KIND, { strict: true }) };
}

test('booking lookup and replay use one global attempt across old, converted and new rows', async t => {
  for (const format of ['old-only', 'mixed', 'jsonl-only']) await t.test(format, t => {
    const f = fixture(t, format);
    assert.equal(ledger([booking('before', 0.12345)]), 1);
    if (format !== 'jsonl-only') {
      assert.equal(readFileSync(f.tsv, 'utf8'), `${API_LEDGER_HEADER}\nmbp\t${since}\tfixture\tjob\tfile\trequest\tanthropic\tclaude-fallback\tbatch\tB\t2\t0\t0\t1\t0.1235\tbefore\n`);
    }
    if (format === 'mixed') {
      appendRecord(KIND, f.rows()[0]);
      f.switchWriter();
      assert.equal(f.rows()[0].source.format, 'jsonl');
    }
    if (format === 'jsonl-only') {
      appendRecord(KIND, { ...f.rows()[0], record_id: 'api-ledger:elsewhere', attempt_id: 'elsewhere',
        file_machine: 'mini', recording_machine: 'mini', executing_machine: 'mini' });
    } else {
      const line = readFileSync(f.tsv, 'utf8').split('\n')[1];
      writeFileSync(join(f.root, KIND, 'mini.tsv'), `${API_LEDGER_HEADER}\n${line.replace(/^mbp/, 'mini').replace(/before$/, 'elsewhere')}\n`);
    }
    t.mock.timers.setTime(Date.parse(until));
    assert.equal(ledgerHas('before'), true);
    assert.equal(ledgerHas('elsewhere'), true);
    assert.equal(ledger([booking('elsewhere')]), 0);
    assert.equal(ledger([booking('before'), booking('with\ttab'), booking('with tab')]), 1);
    assert.equal(ledgerHas('with\ttab'), true);
    assert.equal(ledger([booking('with tab')]), 0);
    const rows = f.rows();
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => row.attempt_id).sort(), ['before', 'elsewhere', 'with tab']);
    if (format !== 'old-only') {
      const newRow = rows.find(row => row.attempt_id === 'with tab');
      assert.equal(newRow.job_id, 'fixture-job');
      assert.equal(newRow.session_id, 'fixture-session');
      assert.equal(newRow.record_id, 'api-ledger:with tab');
    }
    if (format === 'jsonl-only') assert.equal(existsSync(f.tsv), false);
  });
});

test('balance keeps unpriced spend visible and applies provider key and reading bounds after deduplication', async t => {
  for (const format of ['old-only', 'mixed', 'jsonl-only']) await t.test(format, t => {
    const f = fixture(t, format);
    ledger([booking('before')]);
    const imageBooking = { ...booking('image-booking'), provider: 'openai', model: 'gpt-image-1', mode: 'direct', key: null };
    if (format === 'mixed') {
      t.mock.timers.setTime(Date.parse(until));
      ledger([imageBooking]);
      const raw = readFileSync(f.tsv, 'utf8');
      const last = raw.trimEnd().split('\n').at(-1);
      writeFileSync(f.tsv, raw.replace(/\n$/, '\t\n') + last.replace('\tunpriced\t', '\t0.2500\t') + '\n');
      // The converted first booking must keep its position before the equal-time legacy duplicate.
      appendRecord(KIND, f.rows().find(row => row.attempt_id === 'image-booking'));
    }
    if (format === 'mixed') f.switchWriter();
    t.mock.timers.setTime(Date.parse(until));
    ledger([booking('within'), booking('wrong-key', null, 'A')]);
    if (format !== 'mixed') ledger([imageBooking]);
    if (format === 'old-only') writeFileSync(f.tsv, readFileSync(f.tsv, 'utf8').replace(/\n$/, '\t\n'));
    t.mock.timers.setTime(Date.parse('2026-11-14T12:00:00.000Z'));
    ledger([booking('after')]);
    run(f.balance, ['verify', '100', '--source', 'page', '--at', until]);
    assert.match(f.log.mock.calls[0].arguments[0], /1 unpriced and 1 batch row\(s\) in the interval/);
    assert.ok(f.log.mock.calls.some(call => call.arguments[0] === 'spent since\t$0.0000\t1 row(s), 1 unpriced, 1 batch'));
    assert.equal(f.error.mock.callCount(), 0);
    const openai = { ...PROVIDERS.openai, file: join(f.root, 'openai-balance.tsv') };
    writeFileSync(openai.file, `at\tusd\tsource\tstate\tnote\n${since}\t100.00\tpage\tok\t\n`);
    run(openai, ['show']);
    assert.match(f.log.mock.calls.at(-1).arguments[0], /^NOT USABLE\t1 unpriced OpenAI row/);
  });
});

test('strict booking and balance report a torn source without writing another row', async t => {
  for (const format of ['old-only', 'mixed', 'jsonl-only']) await t.test(format, t => {
    const f = fixture(t, format);
    ledger([booking('first')]);
    if (format === 'mixed') { f.switchWriter(); ledger([booking('second')]); }
    const last = f.rows().at(-1);
    const path = join(f.root, last.source.path);
    appendFileSync(path, 'partial');
    const before = readFileSync(path);
    assert.throws(() => ledgerHas('first'), /torn-tail.*final LF/);
    assert.throws(() => ledger([booking('third')]), /torn-tail.*final LF/);
    run(f.balance, ['show']);
    assert.equal(process.exitCode, 4);
    assert.match(f.log.mock.calls.at(-1).arguments[0], /NO COUNT.*(?:incomplete line|torn-tail)/);
    assert.deepEqual(readFileSync(path), before);
  });
});

test('balance distinguishes an absent ledger from an empty archive and reports malformed rows in the legacy window', t => {
  const f = fixture(t, 'old-only');
  run(f.balance, ['show']);
  assert.match(f.log.mock.calls.at(-1).arguments[0], /cost ledger is missing/);
  const dir = join(f.root, KIND);
  mkdirSync(dir);
  writeFileSync(f.tsv, `${API_LEDGER_HEADER}\n`);
  run(f.balance, ['show']);
  assert.match(f.log.mock.calls.at(-1).arguments[0], /^not judged/);
  writeFileSync(f.tsv, `${API_LEDGER_HEADER}\nmbp\t${since}\told-width\n`);
  run(f.balance, ['show']);
  assert.ok(f.log.mock.calls.some(call => call.arguments[0] === 'spent since\t$0.0000\t0 row(s)'));
  appendFileSync(f.tsv, `mbp\t${until}\tbad-width\n`);
  run(f.balance, ['show']);
  assert.match(f.log.mock.calls.at(-1).arguments[0], /1 malformed ledger row/);
});

test('OpenAI reservation authority allows a first reading and a $0 floor and survives release of another job', async t => {
  const authority = 'Approved for this job\tby the user\n2 Dec 2026';
  const flag = ['--below-floor-authority', authority];
  for (const state of ['ok', 'initial', 'blocked', 'no reading', 'unpriced', 'malformed', 'six-column reading']) await t.test(state, t => {
    const f = fixture(t, 'old-only');
    ledger([booking('before')]);
    const file = join(f.root, 'openai-balance.tsv');
    const reservations = join(f.root, 'openai-balance-reservations.tsv');
    if (state === 'six-column reading') {
      writeFileSync(file, `at\tusd\tsource\tstate\tnote\n${since}\t21.25\tpage\tinitial\t\textra\n`);
    } else if (state !== 'no reading') {
      const reading = ['initial', 'blocked'].includes(state) ? state : 'ok';
      writeFileSync(file, `at\tusd\tsource\tstate\tnote\n${since}\t21.25\tpage\t${reading}\t\n`);
    }
    if (state === 'unpriced') {
      t.mock.timers.setTime(Date.parse(until));
      ledger([{ ...booking('unpriced'), provider: 'openai', model: 'unknown-openai-model', mode: 'direct', key: null }]);
    }
    if (state === 'malformed') appendFileSync(f.tsv, `mbp\t${until}\tbad-width\n`);
    const cli = (...args) => spawnSync(process.execPath, ['api/openai-balance.mjs', ...args], {
      cwd: new URL('../../', import.meta.url), encoding: 'utf8', env: { ...process.env, OPENAI_BALANCE_FILE: file },
    });
    if (state === 'six-column reading') {
      const malformed = cli('reserve', '1', '--job', 'fixture', ...flag);
      assert.equal(malformed.status, 2, `${malformed.stdout}${malformed.stderr}`);
      assert.match(malformed.stderr, /openai-balance\.tsv line 2 is malformed/);
      assert.equal(existsSync(reservations), false);
      const held = `at\tjob\tusd\n${since}\tfixture\t1.0000\n`;
      writeFileSync(reservations, held);
      for (const args of [
        ['show'],
        ['checkpoint', '21.25', '--source', 'page', '--at', until],
        ['verify', '21.25', '--source', 'page', '--at', until],
        ['release', '--job', 'fixture'],
      ]) {
        const result = cli(...args);
        assert.equal(result.status, 2, `${args[0]}\n${result.stdout}${result.stderr}`);
        assert.match(result.stderr, /openai-balance\.tsv line 2 is malformed/);
      }
      assert.equal(readFileSync(reservations, 'utf8'), held);
      return;
    }
    if (state === 'initial') {
      const ordinary = cli('reserve', '1', '--job', 'ordinary');
      assert.equal(ordinary.status, 4, ordinary.stderr);
      assert.match(ordinary.stdout, /NOT USABLE\tunverified: compare a second reading with verify/);
      assert.equal(existsSync(reservations), false);

      const exact = cli('reserve', '21.25', '--job', 'fixture', ...flag);
      assert.equal(exact.status, 0, `${exact.stdout}${exact.stderr}`);
      assert.match(exact.stdout, /count after it \$0\.0000/);
      const saved = readFileSync(reservations, 'utf8');
      assert.ok(saved.includes(`\tfixture\t21.2500\t${JSON.stringify(authority)}\n`));

      const shown = cli('show');
      assert.equal(shown.status, 4, shown.stderr);
      assert.match(shown.stdout, /NOT USABLE\tunverified: compare a second reading with verify/);
      const over = cli('reserve', '0.0001', '--job', 'too-much', ...flag);
      assert.equal(over.status, 4, over.stderr);
      assert.equal(over.stderr.trim(), 'NO ROOM\t$0.0001 would take the count to $-0.0001');

      t.mock.timers.setTime(Date.parse(until));
      ledger([{ ...booking('unpriced'), provider: 'openai', model: 'unknown-openai-model', mode: 'direct', key: null }]);
      const unpriced = cli('reserve', '0', '--job', 'unpriced', ...flag);
      assert.equal(unpriced.status, 4, unpriced.stderr);
      assert.match(unpriced.stdout, /1 row\(s\), 1 unpriced/);
      assert.equal(readFileSync(reservations, 'utf8'), saved);
      return;
    }
    if (state !== 'ok') {
      const result = cli('reserve', '1', '--job', 'fixture', ...flag);
      assert.equal(result.status, 4, result.stderr);
      assert.match(result.stdout, /NOT USABLE\t(?:blocked|no reading|1 unpriced|1 malformed)/);
      assert.equal(existsSync(reservations), false);
      return;
    }
    writeFileSync(reservations, `at\tjob\tusd\n${since}\tlegacy\t1.2500\n`);
    const showLegacy = cli('show');
    assert.equal(showLegacy.status, 0, showLegacy.stderr);
    assert.ok(showLegacy.stdout.includes(`reserved\tlegacy\t$1.2500\tsince ${since}\n`));
    const ordinary = cli('reserve', '1', '--job', 'ordinary');
    assert.equal(ordinary.status, 4, ordinary.stderr);
    assert.equal(ordinary.stderr.trim(), 'NO ROOM\t$1.0000 would take the count to $19.0000');
    assert.equal(cli('reserve', '8.75', '--job', 'fixture', '--below-floor-authority', '  ').status, 2);
    const first = cli('reserve', '11.25', '--job', 'first', '--below-floor-authority', 'Approved for the first job');
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /count after it \$8\.7500/);
    const over = cli('reserve', '8.7501', '--job', 'too-much', ...flag);
    assert.equal(over.status, 4, over.stderr);
    assert.equal(over.stderr.trim(), 'NO ROOM\t$8.7501 would take the count to $-0.0001');
    const exact = cli('reserve', '8.75', '--job', 'fixture', ...flag);
    assert.equal(exact.status, 0, exact.stderr);
    assert.match(exact.stdout, /count after it \$0\.0000/);
    const shown = cli('show');
    assert.equal(shown.status, 4, shown.stderr);
    assert.match(shown.stdout, /count\t\$0\.0000\tfloor \$20/);
    assert.ok(shown.stdout.split('\n').some(line => line.startsWith('reserved\tfixture\t') && line.endsWith(JSON.stringify(authority))));
    assert.equal(cli('release', '--job', 'legacy').status, 0);
    assert.ok(cli('show').stdout.includes(JSON.stringify(authority)));
    assert.equal(cli('reserve', '0.0001', '--job', 'ordinary').status, 4);
  });
});
