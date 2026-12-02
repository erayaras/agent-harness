import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Failure modes (each case below names its own): the acceptance chain commits something other than the reviewed delivery, commits
// on a review that is not a current ACCEPT, or leaves an unclear state. The real chain, commit-group.sh and acceptance-fingerprint.sh run against
// a temporary HOME and a real temporary git repo named like an app (with expo/); only the narrow gate is a stub (ACCEPT_NARROW_GATE).
// ACCEPT_TEST_SCRIPT points a red run at a mutated copy of the whole script set (never at the real files).
// Process ownership: every gate stub records its own process-group id as its first action in the fixture-owned file named by
// ACCEPT_TEST_GROUP_LOG (the chain spawns the gate detached, so the stub's PID is its group id); the teardown signals only the
// chain's group and the recorded gate groups. ACCEPT_TEST_OUTER_LOG (optional, set by the caller of `node --test`) is an outer
// record: each chain appends `zincir <pid>` and each gate `group <pgid>`, so a runner can check and end exactly what the suite started.
// The commit-window tests (jj, kk) also record commit-group.sh's own process group (the chain spawns it detached) from a git shim.
// Under the outer record, INT, TERM and HUP end this process between two event-loop turns (exit 128+n), never between a chain's
// spawn and its record line, which runChain does in one synchronous turn; the runner then ends what was recorded.
if (process.env.ACCEPT_TEST_OUTER_LOG) {
  for (const [s, c] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(s, () => process.exit(c));
}
const here = dirname(fileURLToPath(import.meta.url));
const dir = process.env.ACCEPT_TEST_SCRIPT ?? here;
const CHAIN = join(dir, 'acceptance-chain.mjs');
const COMMIT_GROUP = join(dir, 'commit-group.sh');
const FINGERPRINT = join(dir, 'acceptance-fingerprint.sh');
const GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];
const FIXED = {
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  GIT_CONFIG_NOSYSTEM: '1',
};
const NAME = 'cx-job';
const APP = 'fixapp';
const AUTHORITY = 'user 19 Nov 2026: commit authority for this job';
const MESSAGE = 'fixapp: reviewed job';
const SIG = 'Co-Authored-By: Test <test@example.com>';

// The first lines of every gate stub: record the group (fixture file, then the optional outer record) before anything else, and
// start nothing once the teardown has begun (`<record>.closing` exists). The teardown writes that sentinel before it reads the
// record, so a gate either is in the record the teardown reads or sees the sentinel and exits.
const GATE_RECORD = [
  'if [ -n "${ACCEPT_TEST_GROUP_LOG:-}" ]; then echo $$ >> "$ACCEPT_TEST_GROUP_LOG" || exit 97; fi',
  'if [ -n "${ACCEPT_TEST_OUTER_LOG:-}" ]; then echo "group $$" >> "$ACCEPT_TEST_OUTER_LOG" || exit 97; fi',
  'if [ -n "${ACCEPT_TEST_GROUP_LOG:-}" ] && [ -e "$ACCEPT_TEST_GROUP_LOG.closing" ]; then exit 96; fi',
  '',
].join('\n');

const worlds = [];
test.afterEach(() => {
  for (const w of worlds.splice(0)) rmSync(w.home, { recursive: true, force: true });
});

function cleanEnv(extra = {}) {
  const e = { ...process.env };
  for (const v of [...GIT_VARS, 'ACCEPT_NARROW_GATE', 'COMMIT_SIGNATURE', 'COMMIT_HEAD', 'COMMIT_FINGERPRINT', 'RELEASE_ID', 'ACCEPT_TEST_PAUSE', 'ACCEPT_TEST_SIGNAL', 'ACCEPT_TEST_TERM_MS', 'ACCEPT_TEST_GROUP_LOG']) delete e[v];
  return { ...e, ...FIXED, ...extra };
}

function sh(cwd, cmd, args, env = cleanEnv()) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// projects: the projects root under HOME, passed as RELEASE_PROJECTS_DIR (the app repo and commit-group.sh's git lock folder
// follow-ups/in-flight/locks); the chain's logs stay under HOME/Projects either way.
function world(appName = APP, projects = 'Projects') {
  const home = mkdtempSync(join(tmpdir(), 'accept-chain-'));
  const proj = join(home, projects);
  const inflight = join(home, 'Projects/follow-ups/in-flight');
  const logs = join(inflight, 'logs');
  for (const d of ['logs', 'locks', 'directives']) mkdirSync(join(inflight, d), { recursive: true });
  mkdirSync(join(proj, 'follow-ups/in-flight/locks'), { recursive: true });
  const repo = join(proj, appName);
  mkdirSync(join(repo, 'expo'), { recursive: true });
  const w = { home, proj, inflight, logs, repo };
  worlds.push(w);
  const g = (...args) => {
    const r = sh(repo, 'git', args, w.env());
    assert.equal(r.code, 0, `git ${args.join(' ')} failed: ${r.err}`);
    return r.out;
  };
  w.env = (extra = {}) => cleanEnv({ HOME: home, RELEASE_PROJECTS_DIR: proj, ...extra });
  w.git = g;
  g('init', '-q');
  g('config', 'user.name', 'Test');
  g('config', 'user.email', 'test@example.com');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.filemode', 'true');
  writeFileSync(join(repo, 'expo/package.json'), '{}\n');
  writeFileSync(join(repo, 'a.txt'), 'a1\n');
  writeFileSync(join(repo, 'b.txt'), 'b1\n');
  writeFileSync(join(repo, 'keep.txt'), 'k\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  // The reviewed delivery: a changed file, a deleted file and a new executable file.
  w.change = () => {
    writeFileSync(join(repo, 'a.txt'), 'a2\n');
    rmSync(join(repo, 'b.txt'));
    writeFileSync(join(repo, 'c.sh'), '#!/bin/sh\necho c\n');
    chmodSync(join(repo, 'c.sh'), 0o755);
  };
  w.pathList = join(home, 'list.txt');
  writeFileSync(w.pathList, 'c.sh\na.txt\nb.txt\n');
  w.fingerprint = () => {
    const r = sh(repo, FINGERPRINT, [repo, w.pathList], w.env());
    assert.equal(r.code, 0, `acceptance-fingerprint: ${r.err}`);
    return r.out.trim();
  };
  w.review = ({ round = 1, text = 'ACCEPT\n\nAll good.', fingerprint, exit = '0\n', done = true, directive, name = NAME } = {}) => {
    const ev = [{ type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed' }];
    writeFileSync(join(logs, `${name}.jsonl`), ev.map((e) => JSON.stringify(e)).join('\n') + '\n');
    writeFileSync(join(logs, `${name}.exit`), exit);
    if (done) writeFileSync(join(logs, `done-${name}`), '');
    for (let t = 1; t < round; t++) writeFileSync(join(logs, `${name}.t${t}.jsonl`), '{"type":"turn.completed"}\n');
    const body = directive ?? (fingerprint === null ? 'review directive\n' : `review directive\nfingerprint: ${fingerprint}\n`);
    writeFileSync(join(inflight, 'directives', round === 1 ? `${name}.prompt` : `${name}.t${round}.prompt`), body);
  };
  w.gate = (name, body) => {
    const p = join(home, name);
    writeFileSync(p, `#!/bin/sh\n${GATE_RECORD}touch "$GATE_TMP/ran"\n${body}\n`);
    chmodSync(p, 0o755);
    return p;
  };
  w.snap = () => ({ head: g('rev-parse', 'HEAD').trim(), index: g('diff', '--cached', '--name-only'), status: g('status', '--porcelain', '-uall') });
  w.args = ({ round = '1', fingerprint, authority = AUTHORITY, message = MESSAGE, app = APP, name = NAME } = {}) => {
    const a = [];
    if (authority !== null) a.push('--authority', authority);
    a.push('--fingerprint', fingerprint ?? w.fingerprint(), '--message', message, app, name, round, w.pathList);
    return a;
  };
  w.run = (args, extra = {}, script = CHAIN, detached = false) => runChain(w, args, extra, script, detached);
  return w;
}

// detached: the chain leads its own process group from the spawn on (its PID is the group id), so a test can signal the whole group.
function runChain(w, args, extra = {}, script = CHAIN, detached = false) {
  const child = spawn('node', [script, ...args], { cwd: w.home, env: w.env(extra), stdio: ['ignore', 'pipe', 'pipe'], detached });
  if (process.env.ACCEPT_TEST_OUTER_LOG && Number.isInteger(child.pid)) {
    try {
      appendFileSync(process.env.ACCEPT_TEST_OUTER_LOG, `zincir ${child.pid}\n`);
    } catch (e) {
      // An unrecorded chain is not left running: end it (its group when detached) before the failure propagates.
      try {
        process.kill(detached ? -child.pid : child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      throw e;
    }
  }
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (err += d));
  const done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out, err })));
  return { child, done };
}

const line = (head, tail, extra = {}) => `ACCEPT CHAIN ${head} ${APP} ${NAME} round=${extra.round ?? 1} authority="${extra.authority ?? AUTHORITY}" | ${tail}`;

test('(a) a ACCEPT with a green gate commits exactly the listed files (new executable, changed, deleted) with the given message and signature', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const gate = w.gate('gate-ok.sh', 'echo "narrow gate rc=0"');
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate, COMMIT_SIGNATURE: SIG }).done;
  assert.equal(r.code, 0, r.out + r.err);
  const lines = r.out.trimEnd().split('\n');
  assert.equal(lines.length, 1, 'exactly one stdout line');
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.equal(lines[0], line(`COMMIT sha=${sha.slice(0, 8)}`, MESSAGE));
  assert.equal(w.git('rev-list', '--count', `${before.head}..HEAD`).trim(), '1');
  assert.equal(w.git('rev-parse', 'HEAD~1').trim(), before.head);
  assert.equal(w.git('diff-tree', '--no-commit-id', '--name-status', '-r', '--no-renames', 'HEAD').trim().split('\n').sort().join('|'), 'A\tc.sh|D\tb.txt|M\ta.txt');
  assert.match(w.git('ls-tree', 'HEAD', 'c.sh'), /^100755 blob /, 'the executable bit is committed');
  assert.match(w.git('log', '-1', '--format=%B'), new RegExp(`^${MESSAGE}\\n\\n${SIG}\\n+$`));
  assert.equal(w.git('diff', '--cached', '--name-only'), '', 'index empty');
  assert.equal(w.git('status', '--porcelain', '-uall'), '', 'worktree clean');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts.length, 1);
  assert.equal(rec.attempts[0].commit_sha, sha);
  assert.equal(rec.attempts[0].head_before, before.head);
  assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'lock released');
});

test('(b) a red gate: no commit, index empty, one line naming the first nonzero rc=', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const gate = w.gate('gate-red.sh', 'echo "eslint rc=0"; echo "typecheck rc=1"; echo "narrow gate rc=1"; exit 1');
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r.code, 13, r.out + r.err);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=5', `gate failed: typecheck rc=1 (output: ${join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)})`));
  assert.deepEqual(w.snap(), before);
  assert.equal(before.index, '');
});

test('(c) a FIX verdict: the gate never runs and nothing changes', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint, text: 'FIX\n\nfix the thing' });
  const before = w.snap();
  const gate = w.gate('gate-ok.sh', 'echo "narrow gate rc=0"');
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r.code, 10);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=2', 'verdict=FIX (expected ACCEPT)'));
  assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate folder never created');
  assert.deepEqual(w.snap(), before);
});

test('(d) a superseded turn (its log already archived): stop at step 2', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  writeFileSync(join(w.logs, `${NAME}.t1.jsonl`), '{"type":"turn.completed"}\n');
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 10);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=2', `round is archived (${NAME}.t1.jsonl exists)`));
  assert.deepEqual(w.snap(), before);
});

test('(e) a missing --authority is exit 1 and nothing runs', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint, authority: null }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 1);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=1', '--authority is required and cannot be blank', { authority: '' }));
  assert.deepEqual(w.snap(), before);
});

test('(f) a foreign uncommitted file: stop at step 3 naming it, the gate does not run', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  writeFileSync(join(w.repo, 'foreign.txt'), 'not mine\n');
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 11);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=3', "repo changes differ from LIST. Extra: foreign.txt; missing: -"));
  assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate not run');
  assert.deepEqual(w.snap(), before);
});

test('(g) a listed file changed after the fingerprint was taken: stop at step 4', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  writeFileSync(join(w.repo, 'a.txt'), 'a3 (edited after the review)\n');
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 12);
  assert.ok(r.out.startsWith(`ACCEPT CHAIN STOPPED stage=4 ${APP} ${NAME} round=1 authority="${AUTHORITY}" | content fingerprint differs: expected ${fingerprint.slice(0, 12)}…, got `), r.out);
  assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate not run');
  assert.deepEqual(w.snap(), before);
});

test('(h) a gate that changes a listed file: stop at step 6, no commit', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const gate = w.gate('gate-mutates.sh', `echo "more" >> "${join(w.repo, 'a.txt')}"\necho "narrow gate rc=0"`);
  const headBefore = w.snap().head;
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r.code, 12, r.out);
  assert.match(r.out, /^ACCEPT CHAIN STOPPED stage=6 fixapp cx-job round=1 authority=".*" \| content fingerprint differs/);
  assert.equal(w.snap().head, headBefore);
  assert.equal(w.snap().index, '');
});

test('(i) a refused repo name (foundation) is exit 1 even for an otherwise eligible repo: no gate, no commit', async () => {
  // A real git repo named foundation with expo/, a ACCEPT review and a green gate: only the refused-name check can stop it.
  const w = world('foundation');
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ app: 'foundation', fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out.trimEnd(), `ACCEPT CHAIN STOPPED stage=1 foundation ${NAME} round=1 authority="${AUTHORITY}" | unsupported repo: foundation`);
  assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate not run');
  assert.deepEqual(w.snap(), before);
});

test('(j) commit-group.sh with a wrong COMMIT_FINGERPRINT: exit 7, no commit, the stage is left as is', () => {
  const w = world();
  w.change();
  const head = w.snap().head;
  const r = sh(w.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], w.env({ COMMIT_FINGERPRINT: 'f'.repeat(64) }));
  assert.equal(r.code, 7, r.out + r.err);
  assert.match(r.out, /Fingerprint mismatch/);
  assert.equal(w.snap().head, head);
  assert.equal(w.git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort().join(','), 'a.txt,b.txt,c.sh');
});

// commit-group.sh as it was at commit 776f56f of the source repository, before the fingerprint mode; its
// Turkish comments and messages are kept byte for byte because the tests compare against its behaviour.
const baseVersion = () => ({ code: 0, out: readFileSync(join(here, 'fixtures/commit-group-base-776f56f.sh'), 'utf8') });

test('(k) commit-group.sh without COMMIT_FINGERPRINT behaves as the fixed base 776f56f: same output, same commit, and a caller-owned TMPD survives', () => {
  // The fixed pre-change version (commit 776f56f of the source repository), frozen as a fixture, never the moving HEAD.
  const old = baseVersion();
  assert.equal(old.code, 0, 'base version readable');
  const run = (script) => {
    const w = world();
    w.change();
    // The caller's own folder, inherited as TMPD; neither version may delete it when COMMIT_FINGERPRINT is unset.
    const callerDir = mkdtempSync(join(tmpdir(), 'accept-caller-'));
    const sentinel = join(callerDir, 'keep.txt');
    writeFileSync(sentinel, 'caller data\n');
    try {
      const p = script === 'new' ? COMMIT_GROUP : join(w.home, 'commit-group-base.sh');
      if (script !== 'new') {
        writeFileSync(p, old.out);
        chmodSync(p, 0o755);
      }
      // The base version reads the signature under its pre-rename name.
      const r = sh(w.repo, p, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], w.env({ COMMIT_SIGNATURE: SIG, COMMIT_IMZA: SIG, TMPD: callerDir }));
      return { r, head: w.snap().head, tree: w.git('rev-parse', 'HEAD^{tree}').trim(), kept: existsSync(sentinel) };
    } finally {
      rmSync(callerDir, { recursive: true, force: true });
    }
  };
  const a = run('new');
  const b = run('base');
  assert.equal(a.r.code, 0, a.r.out + a.r.err);
  assert.equal(a.r.out, b.r.out.replace(/\[(\d+) dosya\](?= rc=0\n$)/, '[$1 files]'), 'same output with the file count translated');
  assert.equal(a.r.err, b.r.err, 'same stderr');
  assert.equal(a.r.code, b.r.code);
  assert.equal(a.head, b.head, 'same commit');
  assert.equal(b.kept, true, 'the base version leaves the caller folder');
  assert.equal(a.kept, true, 'the caller-owned TMPD still exists after the run');
  assert.doesNotMatch(a.r.out, /sha=/);
});

test('(l) a second run after the commit step started is refused (exit 1) from the run record', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const gate = w.gate('gate-ok.sh', 'echo "narrow gate rc=0"');
  const first = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(first.code, 0, first.out + first.err);
  const head = w.snap().head;
  const second = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(second.code, 1);
  assert.match(second.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=1 fixapp cx-job round=1 authority=".*" \| a previous attempt started the commit step/);
  assert.equal(w.snap().head, head, 'no second commit');
});

test('(m) a review directive without the fingerprint line stops at step 2', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint: null });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 10);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=2', `review directive has no "fingerprint: <SHA>" or "fingerprint[${APP}]: <SHA>" line (${NAME}.prompt)`));
  assert.deepEqual(w.snap(), before);
});

test('(m2) a multi-repo directive: this app\'s fingerprint[APP] line is checked and the other repos\' lines are not read', async () => {
  const other = 'f'.repeat(64);
  const multi = (own) => `review directive\n\n- foundation\nfingerprint[foundation]: ${other}\n- ${APP}\nfingerprint[${APP}]: ${own}\n`;
  const gate = (w) => w.gate('gate-ok.sh', 'echo "narrow gate rc=0"');

  const ok = world();
  ok.change();
  const fingerprint = ok.fingerprint();
  ok.review({ directive: multi(fingerprint) });
  const r = await ok.run(ok.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate(ok), COMMIT_SIGNATURE: SIG }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN COMMIT sha=/);

  const wrong = world();
  wrong.change();
  const fp2 = wrong.fingerprint();
  wrong.review({ directive: multi(other) });
  const before = wrong.snap();
  const r2 = await wrong.run(wrong.args({ fingerprint: fp2 }), { ACCEPT_NARROW_GATE: gate(wrong) }).done;
  assert.equal(r2.code, 10);
  assert.equal(r2.out.trimEnd(), line('STOPPED stage=2', `review directive has a different "fingerprint[${APP}]: <SHA>" line (${NAME}.prompt)`));
  assert.deepEqual(wrong.snap(), before);

  const both = world();
  both.change();
  const fp3 = both.fingerprint();
  both.review({ directive: `review directive\nfingerprint: ${fp3}\nfingerprint[${APP}]: ${fp3}\n` });
  const r3 = await both.run(both.args({ fingerprint: fp3 }), { ACCEPT_NARROW_GATE: gate(both) }).done;
  assert.equal(r3.code, 10);
  assert.equal(r3.out.trimEnd(), line('STOPPED stage=2', `review directive has both "fingerprint:" and "fingerprint[${APP}]:" lines (${NAME}.prompt)`));

  const onlyOther = world();
  onlyOther.change();
  const fp4 = onlyOther.fingerprint();
  onlyOther.review({ directive: `review directive\nfingerprint[foundation]: ${fp4}\n` });
  const r4 = await onlyOther.run(onlyOther.args({ fingerprint: fp4 }), { ACCEPT_NARROW_GATE: gate(onlyOther) }).done;
  assert.equal(r4.code, 10, 'another repo\'s line never stands for this app');

  // Like the plain form, a field starts at the beginning of its line: an indented tagged line is not read.
  const indented = world();
  indented.change();
  const fp6 = indented.fingerprint();
  indented.review({ directive: `review directive\n- ${APP}\n  fingerprint[${APP}]: ${fp6}\n` });
  const r6 = await indented.run(indented.args({ fingerprint: fp6 }), { ACCEPT_NARROW_GATE: gate(indented) }).done;
  assert.equal(r6.code, 10);
  assert.equal(r6.out.trimEnd(), line('STOPPED stage=2', `review directive has no "fingerprint: <SHA>" or "fingerprint[${APP}]: <SHA>" line (${NAME}.prompt)`));
});

test('(n) a message whose first line is FIX but that says ACCEPT later does not commit', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint, text: 'FIX\n\nThe delivery is not good. Later I might say ACCEPT.' });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 10);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=2', 'verdict=FIX (expected ACCEPT)'));
  assert.deepEqual(w.snap(), before);
});

test('(n2) a review whose first line is the pre-rename KABUL is not an ACCEPT: the live chain reads only the English verdict', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint, text: 'KABUL\n\nAll good.' });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 10);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=2', 'verdict=KABUL (expected ACCEPT)'));
  assert.deepEqual(w.snap(), before);
});

test('(n3) RELEASE_PROJECTS_DIR selects an app root other than HOME/Projects: the chain commits the delivery found there', async () => {
  const w = world(APP, 'other-projects');
  assert.equal(existsSync(join(w.home, 'Projects', APP)), false, 'the default root has no such app');
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const base = w.snap().head;
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.notEqual(w.snap().head, base, 'a commit was made in the repo under the overridden root');
  assert.equal(w.git('log', '-1', '--format=%s').trim(), MESSAGE);
});

test('(o) a foreign file appearing between step 6 and the commit: commit-group exits 8 under the git lock, no commit', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const pauseDir = join(w.home, 'isaret');
  mkdirSync(pauseDir);
  const before = w.snap();
  const run = w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"'), ACCEPT_TEST_PAUSE: '6', ACCEPT_TEST_SIGNAL: pauseDir });
  for (let i = 0; i < 400 && !existsSync(join(pauseDir, 'paused')); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(existsSync(join(pauseDir, 'paused')), true, 'the chain reached the pause after step 6');
  writeFileSync(join(w.repo, 'foreign.txt'), 'appeared in the gap\n');
  writeFileSync(join(pauseDir, 'continue'), '');
  const r = await run.done;
  assert.equal(r.code, 14, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| commit-group=8 stage=empty; Repo changes differ/);
  assert.equal(w.snap().head, before.head, 'no commit');
  assert.equal(w.git('diff', '--cached', '--name-only'), '');
});

test('(p) a gate that does not run (stub exits 2): exit 16, no commit', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const gate = w.gate('gate-empty.sh', 'echo "no changed files; gate not run"; exit 2');
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r.code, 16);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=5', `gate did not run (exit=2); output: ${join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)}`));
  assert.deepEqual(w.snap(), before);
});

// (q) "a symlink in LIST is exit 1" was removed as a duplicate: the fingerprint layer (acceptance-fingerprint.sh tree mode, "symlink in the
// list", exit 1 before the gate and before any git write) rejects the same link; the chain's early type check only changes the line.

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Starts the chain with a gate stub that leaves a background child in the gate's process group and runs `body(run, childPid)`.
// The test owns the launch from the spawn on: the chain's group from the spawn (detached) and every gate group from the gate's
// own first action (the record `groupRecord`), so the finally ends them even when the start-up assertion (pid marker) fails or the
// chain has already died. `marker: false` withholds the pid marker.
async function withTermGate(w, childBody, extra, body, { marker = true } = {}) {
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const groupRecord = join(w.home, 'gate-groups');
  const pidLine = marker ? 'echo $! > "$GATE_TMP/pid"\n' : '';
  const gate = w.gate('gate-child.sh', `${childBody}\n${pidLine}wait`);
  const run = w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate, ACCEPT_TEST_GROUP_LOG: groupRecord, ...extra }, CHAIN, true);
  try {
    const gateDir = join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`);
    // The marker is awaited only while the chain runs: a chain that died (or a withheld marker) fails the assertion at once.
    for (let i = 0; i < 400 && !existsSync(join(gateDir, 'pid')) && chainRunning(run); i++) await sleepMs(50);
    assert.equal(existsSync(join(gateDir, 'pid')), true, 'the gate started');
    await new Promise((r) => setTimeout(r, 100));
    let childPid = null;
    try {
      childPid = Number(readFileSync(join(gateDir, 'pid'), 'utf8').trim());
    } catch {
      // not published
    }
    await body(run, childPid);
  } finally {
    await teardownChain(run, Number(extra.ACCEPT_TEST_TERM_MS ?? 30000), groupRecord);
  }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const groupAlive = (pgid) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const chainRunning = (run) => run.child.exitCode === null && run.child.signalCode === null;

// A signal goes only to a recorded group id above 1 (never 0, 1 or a negative id, which would reach other processes).
const ownGroup = (g) => Number.isInteger(g) && g > 1;
const signalGroup = (g, sig) => {
  if (!ownGroup(g)) return;
  try {
    process.kill(-g, sig);
  } catch {
    // gone
  }
};
// The gate groups the fixture recorded (one decimal id per line, written by each gate stub as its first action).
function recordedGroups(groupRecord) {
  let text = '';
  try {
    text = readFileSync(groupRecord, 'utf8');
  } catch {
    return [];
  }
  return [...new Set(text.split('\n').filter((l) => /^[1-9][0-9]*$/.test(l)).map(Number))].filter(ownGroup);
}

// Teardown owned from the spawn, with no ps snapshot and no parent-child walk: first the sentinel that keeps a late gate from
// starting anything, then TERM to the chain's group (its PID, spawned detached) and a wait past the chain's own stop (its TERM
// wait, the KILL wait that follows, a margin), then KILL to the chain group and every recorded gate group until none is alive.
async function teardownChain(run, termMs, groupRecord) {
  try {
    writeFileSync(`${groupRecord}.closing`, '');
  } catch {
    // the fixture folder is gone: a gate can neither record itself nor pass its record step
  }
  const pgid = run.child.pid;
  if (chainRunning(run)) signalGroup(pgid, 'SIGTERM');
  const limit = Date.now() + termMs + 5000 + 3000;
  while (chainRunning(run) && Date.now() < limit) await sleepMs(100);
  const end = Date.now() + 5000;
  for (;;) {
    const alive = [pgid, ...recordedGroups(groupRecord)].filter((g) => ownGroup(g) && groupAlive(g));
    if (alive.length === 0 || Date.now() >= end) break;
    for (const g of alive) signalGroup(g, 'SIGKILL');
    await sleepMs(50);
  }
  await Promise.race([run.done, sleepMs(2000)]);
}

test('(r) SIGTERM during the gate ends the gate process group, releases the lock and exits 143', async () => {
  const w = world();
  w.change();
  await withTermGate(w, 'sleep 7331 &', {}, async (run, childPid) => {
    let timer;
    try {
      run.child.kill('SIGTERM');
      const timeout = new Promise((r) => {
        timer = setTimeout(() => r('timeout'), 10000);
      });
      const r = await Promise.race([run.done, timeout]);
      assert.notEqual(r, 'timeout', 'the chain ended after TERM');
      assert.equal(r.code, 143);
      assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=5 fixapp cx-job round=1 authority=".*" \| interrupted \(SIGTERM\)/);
      assert.equal(isAlive(childPid), false, 'the gate child is gone');
      assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'lock released');
      assert.equal(w.snap().index, '');
    } finally {
      clearTimeout(timer);
    }
  });
});

test('(s) a pre-commit hook that stages an extra file: commit-group exits 9 naming it, the chain exits 17, the commit stays', async () => {
  const hook = '#!/bin/sh\necho extra > other.txt\ngit add other.txt\n';
  // commit-group.sh directly.
  const d = world();
  d.change();
  const directFingerprint = d.fingerprint();
  const dHead = d.snap().head;
  writeFileSync(join(d.repo, '.git/hooks/pre-commit'), hook);
  chmodSync(join(d.repo, '.git/hooks/pre-commit'), 0o755);
  const cg = sh(d.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: directFingerprint, COMMIT_HEAD: dHead }));
  assert.equal(cg.code, 9, cg.out + cg.err);
  const dSha = d.git('rev-parse', 'HEAD').trim();
  assert.notEqual(dSha, dHead, 'the commit is still there');
  assert.match(cg.out, new RegExp(`Commit path set differs: sha=${dSha} extra: other\\.txt; missing: -`));
  // The whole chain.
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  writeFileSync(join(w.repo, '.git/hooks/pre-commit'), hook);
  chmodSync(join(w.repo, '.git/hooks/pre-commit'), 0o755);
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 17, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, before.head, 'the commit is still there');
  assert.equal(w.git('rev-parse', 'HEAD~1').trim(), before.head);
  assert.match(w.git('diff-tree', '-r', '--no-commit-id', '--name-only', '--no-renames', 'HEAD'), /^other\.txt$/m);
  assert.match(r.out, new RegExp(`STOPPED stage=7 .* \\| commit-group=9 sha=${sha} .*extra: other\\.txt`));
});

test('(t) gate evidence: a silent exit 0 and a queue code wrapped in exit 1 are exit 16, never a commit', async () => {
  const silent = world();
  silent.change();
  const silentFingerprint = silent.fingerprint();
  silent.review({ fingerprint: silentFingerprint });
  const sBefore = silent.snap();
  const r1 = await silent.run(silent.args({ fingerprint: silentFingerprint }), { ACCEPT_NARROW_GATE: silent.gate('gate-silent.sh', 'exit 0') }).done;
  assert.equal(r1.code, 16, r1.out + r1.err);
  assert.match(r1.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=5 fixapp cx-job round=1 authority=".*" \| missing gate evidence/);
  assert.deepEqual(silent.snap(), sBefore);

  const queued = world();
  queued.change();
  const queuedFingerprint = queued.fingerprint();
  queued.review({ fingerprint: queuedFingerprint });
  const qBefore = queued.snap();
  const gate = queued.gate('gate-queue.sh', 'echo "typecheck rc=75"; echo "narrow gate rc=1"; exit 1');
  const r2 = await queued.run(queued.args({ fingerprint: queuedFingerprint }), { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r2.code, 16, r2.out + r2.err);
  assert.match(r2.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=5 fixapp cx-job round=1 authority=".*" \| gate did not run \(queue\): typecheck rc=75/);
  assert.deepEqual(queued.snap(), qBefore);
});

test('(u) a gate child that ignores TERM: the chain exits only after the whole group is gone', async () => {
  const w = world();
  w.change();
  await withTermGate(w, "(trap '' TERM; exec sleep 7332) &", { ACCEPT_TEST_TERM_MS: '1500' }, async (run, childPid) => {
    let timer;
    try {
      run.child.kill('SIGTERM');
      const timeout = new Promise((r) => {
        timer = setTimeout(() => r('timeout'), 15000);
      });
      const r = await Promise.race([run.done, timeout]);
      assert.notEqual(r, 'timeout', 'the chain ended after TERM');
      assert.equal(r.code, 143, r.out + r.err);
      assert.equal(isAlive(childPid), false, 'no gate child is left alive when the chain has exited');
      assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'lock released');
      const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
      assert.match(rec.attempts[0].state, /^stopped: interrupted \(SIGTERM\)/);
    } finally {
      clearTimeout(timer);
    }
  });
});

test('(v) a file whose name contains a quote character commits through the whole chain', async () => {
  const w = world();
  w.change();
  const odd = 'file"name.txt';
  writeFileSync(join(w.repo, odd), 'quoted\n');
  writeFileSync(w.pathList, `c.sh\na.txt\nb.txt\n${odd}\n`);
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.notEqual(w.snap().head, before.head, 'one commit was made');
  assert.equal(w.git('-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', '-z', 'HEAD').split('\0').includes(odd), true, 'the quoted name is in the commit');
  assert.equal(w.git('diff', '--cached', '--name-only'), '');
  assert.equal(w.git('status', '--porcelain', '-uall'), '', 'worktree clean');
});

test('(w) an existing lock: exit 9 LOCK HELD with the owner state, and the lock is left in place', async () => {
  const cases = [
    { label: 'dead owner', pid: () => spawnSync('true').pid, state: 'dead' },
    { label: 'live owner', pid: () => process.pid, state: 'live' },
    { label: 'no pid record', pid: () => null, state: 'unreadable' },
  ];
  for (const c of cases) {
    const w = world();
    w.change();
    const fingerprint = w.fingerprint();
    w.review({ fingerprint });
    const lock = join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`);
    mkdirSync(lock, { recursive: true });
    const pid = c.pid();
    if (pid !== null) writeFileSync(join(lock, 'pid'), `${pid}\n`);
    const before = w.snap();
    const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', 'echo "narrow gate rc=0"') }).done;
    assert.equal(r.code, 9, `${c.label}: ${r.out}${r.err}`);
    assert.match(r.out.trimEnd(), new RegExp(`^ACCEPT CHAIN STOPPED stage=1 fixapp cx-job round=1 authority=".*" \\| LOCK HELD ${lock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} pid=${pid ?? '\\?'} ${c.state}$`), c.label);
    assert.equal(existsSync(lock), true, `${c.label}: the lock is left in place`);
    assert.equal(pid === null ? !existsSync(join(lock, 'pid')) : readFileSync(join(lock, 'pid'), 'utf8').trim() === String(pid), true, `${c.label}: the lock content is untouched`);
    assert.deepEqual(w.snap(), before);
    assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, `${c.label}: gate not run`);
  }
});

const GATE_OK = 'echo "narrow gate rc=0"';
const hookExec = (p) => chmodSync(p, 0o755);

test('(x) an unfinished merge (MERGE_HEAD, empty index, clean status): commit-group exits 8 and the chain exits 14 with that code, no commit', async () => {
  const merging = () => {
    const w = world();
    w.git('checkout', '-q', '-b', 'side');
    w.git('commit', '-q', '--allow-empty', '-m', 'side');
    w.git('checkout', '-q', '-');
    w.git('commit', '-q', '--allow-empty', '-m', 'main');
    w.git('merge', '-q', '--no-commit', '--no-ff', 'side');
    assert.notEqual(sh(w.repo, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], w.env()).code, 1, 'a merge is in progress');
    assert.equal(w.snap().index, '', 'the merge left the index empty');
    w.change();
    return w;
  };
  const d = merging();
  const dHead = d.snap().head;
  const cg = sh(d.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: d.fingerprint(), COMMIT_HEAD: dHead }));
  assert.equal(cg.code, 8, cg.out + cg.err);
  assert.match(cg.out, /Git operation in progress: MERGE_HEAD/);
  assert.equal(d.snap().head, dHead, 'no commit');
  assert.equal(d.snap().index, '');

  const w = merging();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }).done;
  assert.equal(r.code, 14, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| commit-group=8 stage=empty; Git operation in progress: MERGE_HEAD/);
  assert.equal(w.snap().head, before.head, 'no commit');

  // A merge that starts after the guard (between the check and `git commit`): the commit gets two parents, which is exit 9 naming both, commit left in place.
  const h = world();
  h.git('checkout', '-q', '-b', 'side2');
  h.git('commit', '-q', '--allow-empty', '-m', 'side2');
  h.git('checkout', '-q', '-');
  h.git('commit', '-q', '--allow-empty', '-m', 'main moves on');
  h.change();
  const hookFingerprint = h.fingerprint();
  const hHead = h.snap().head;
  // (git reads MERGE_HEAD before it runs hooks, so the race is simulated with a git shim that writes it right before `git commit`.)
  const realGit = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const shim = join(h.home, 'shim');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$1" = commit ]; then "${realGit}" rev-parse side2 > "$("${realGit}" rev-parse --git-dir)/MERGE_HEAD"; fi\nexec "${realGit}" "$@"\n`);
  hookExec(join(shim, 'git'));
  const hc = sh(h.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], h.env({ COMMIT_FINGERPRINT: hookFingerprint, COMMIT_HEAD: hHead, PATH: `${shim}:${process.env.PATH}` }));
  assert.equal(hc.code, 9, hc.out + hc.err);
  const hSha = h.git('rev-parse', 'HEAD').trim();
  assert.match(hc.out, new RegExp(`Commit parent differs: sha=${hSha} .*found: ${hHead} [0-9a-f]{40}`));
  assert.equal(h.git('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 3, 'the commit has two parents');
});

// A copy of the script set whose acceptance-fingerprint.sh fails in --commit mode (post-commit fingerprint cannot be computed).
function isolatedBroken(w) {
  const iso = join(w.home, 'iso');
  mkdirSync(iso);
  for (const f of ['acceptance-chain.mjs', 'commit-group.sh']) {
    writeFileSync(join(iso, f), readFileSync(join(dir, f)));
    chmodSync(join(iso, f), 0o755);
  }
  writeFileSync(join(iso, 'acceptance-fingerprint.sh'), `#!/bin/bash\n[ "$1" = --commit ] && exit 3\nexec "${FINGERPRINT}" "$@"\n`);
  hookExec(join(iso, 'acceptance-fingerprint.sh'));
  return iso;
}

test('(y) a post-commit fingerprint that cannot be computed is exit 10 (chain 15, commit: unknown), never a confirmed mismatch; the commit stays', async () => {
  const d = world();
  d.change();
  const directFingerprint = d.fingerprint();
  const dHead = d.snap().head;
  const dIso = isolatedBroken(d);
  const cg = sh(d.repo, join(dIso, 'commit-group.sh'), [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: directFingerprint, COMMIT_HEAD: dHead }));
  const dSha = d.git('rev-parse', 'HEAD').trim();
  assert.notEqual(dSha, dHead, 'the commit is still there');
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.match(cg.out.trimEnd().split('\n').pop(), new RegExp(`^UNVERIFIED sha=${dSha} acceptance-fingerprint\\.sh --commit exit 3$`), 'the final stdout line is the structured one');

  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const iso = isolatedBroken(w);
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }, join(iso, 'acceptance-chain.mjs')).done;
  assert.equal(r.code, 15, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, before.head, 'the commit is still there');
  assert.match(r.out, new RegExp(`commit-group=10 commit: unknown .*sha=${sha}`));
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit, 'unknown');
  assert.equal(rec.attempts[0].commit_sha, sha);
});

test('(z) a git failure (exit 128) in `diff --cached --check` is exit 10 with the stage left in place, chain 15; not a whitespace failure', async () => {
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const mk = (w) => {
    const shim = join(w.home, 'shim');
    mkdirSync(shim);
    writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$1" = diff ] && [ "$2" = --cached ] && [ "$3" = --check ]; then exit 128; fi\nexec "${real}" "$@"\n`);
    hookExec(join(shim, 'git'));
    return { PATH: `${shim}:${process.env.PATH}` };
  };
  const d = world();
  d.change();
  const directFingerprint = d.fingerprint();
  const dHead = d.snap().head;
  const cg = sh(d.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: directFingerprint, COMMIT_HEAD: dHead, ...mk(d) }));
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.match(cg.out, /Git read failed: diff --cached --check.*staged changes kept/);
  assert.equal(d.snap().head, dHead, 'no commit');
  assert.equal(d.snap().index.split('\n').filter(Boolean).sort().join(','), 'a.txt,b.txt,c.sh', 'the stage is left in place');

  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...mk(w) }).done;
  assert.equal(r.code, 15, r.out + r.err);
  assert.match(r.out.trimEnd(), /commit-group=10 .*Git read failed: diff --cached --check/);
});

test('(aa) a LIST with a NUL byte is exit 1 in acceptance-fingerprint.sh, like the chain', () => {
  const w = world();
  w.change();
  const pathList = join(w.home, 'nul-list.txt');
  writeFileSync(pathList, Buffer.from('a\0.txt\n'));
  const r = sh(w.repo, FINGERPRINT, [w.repo, pathList], w.env());
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out, '', 'no fingerprint is printed');
});

test('(bb) ACCEPT_TEST_TERM_MS is honoured only as a decimal integer 1..30000; Infinity and other values keep the 30000 ms default', async () => {
  const cases = [['Infinity', 30000], ['0', 30000], ['-5', 30000], ['1.5', 30000], ['1e3', 30000], ['30001', 30000], ['abc', 30000], ['', 30000], ['1', 1], ['1500', 1500], ['30000', 30000]];
  for (const [value, want] of cases) {
    const w = world();
    w.change();
    const fingerprint = w.fingerprint();
    w.review({ fingerprint, text: 'FIX\n\nstop early' });
    const r = await w.run(w.args({ fingerprint }), { ACCEPT_TEST_TERM_MS: value }).done;
    assert.equal(r.code, 10, r.out + r.err);
    const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
    assert.equal(rec.attempts[0].term_ms, want, `ACCEPT_TEST_TERM_MS=${JSON.stringify(value)}`);
  }
});

test('(cc) under an inherited errexit (SHELLOPTS=errexit) the unset mode still matches 776f56f (exit 6, whitespace error line); the guarded mode also survives it', () => {
  const old = baseVersion();
  assert.equal(old.code, 0, 'base version readable');
  const files = [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'];
  const dirty = (w) => {
    w.change();
    writeFileSync(join(w.repo, 'a.txt'), 'a2 \n'); // trailing whitespace: `git diff --cached --check` exits 2
  };
  const run = (which) => {
    const w = world();
    dirty(w);
    const p = which === 'new' ? COMMIT_GROUP : join(w.home, 'commit-group-base.sh');
    if (which !== 'new') {
      writeFileSync(p, old.out);
      chmodSync(p, 0o755);
    }
    const head = w.snap().head;
    const r = sh(w.repo, p, files, w.env({ SHELLOPTS: 'errexit' }));
    return { r, headSame: w.snap().head === head, staged: w.git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort().join(',') };
  };
  const a = run('new');
  const b = run('base');
  assert.equal(b.r.code, 6, 'the base exits 6 under errexit');
  assert.equal(a.r.code, 6, a.r.out + a.r.err);
  assert.match(a.r.out, /Whitespace check failed\. Staged changes kept/);
  assert.equal(a.r.out, b.r.out.replace(/CHECK HATA \(stage'de bırakıldı\)\n$/, 'Whitespace check failed. Staged changes kept\n'), 'same output with the whitespace diagnostic translated');
  assert.equal(a.r.err, b.r.err, 'same stderr');
  assert.deepEqual([a.headSame, a.staged], [b.headSame, b.staged], 'same state');
  assert.equal(a.headSame, true);

  // Guarded mode under errexit: whitespace is still 6 (not git's raw 2) and a clean delivery still commits (exit 0).
  const g = world();
  dirty(g);
  writeFileSync(g.pathList, 'c.sh\na.txt\nb.txt\n');
  const gHead = g.snap().head;
  const gr = sh(g.repo, COMMIT_GROUP, files, g.env({ SHELLOPTS: 'errexit', COMMIT_FINGERPRINT: g.fingerprint(), COMMIT_HEAD: gHead }));
  assert.equal(gr.code, 6, gr.out + gr.err);
  assert.match(gr.out, /Whitespace check failed\. Staged changes kept/);
  const c = world();
  c.change();
  const cr = sh(c.repo, COMMIT_GROUP, files, c.env({ SHELLOPTS: 'errexit', COMMIT_FINGERPRINT: c.fingerprint(), COMMIT_HEAD: c.snap().head }));
  assert.equal(cr.code, 0, cr.out + cr.err);
  assert.match(cr.out, /^sha=[0-9a-f]{40}$/m);
});

// A shasum shim that fails once a pre-commit hook has run: every fingerprint before `git commit` is real, the one after it fails.
function shasumFailsAfterCommit(w) {
  const real = sh(here, 'which', ['shasum'], cleanEnv()).out.trim();
  const flag = join(w.home, 'commit-started');
  const shim = join(w.home, 'shim-sum');
  mkdirSync(shim);
  writeFileSync(join(shim, 'shasum'), `#!/bin/bash\n[ -e "${flag}" ] && exit 1\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'shasum'));
  writeFileSync(join(w.repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch "${flag}"\n`);
  hookExec(join(w.repo, '.git/hooks/pre-commit'));
  return { PATH: `${shim}:${process.env.PATH}` };
}

test('(dd) a checksum that fails after a real commit is never a fingerprint: acceptance-fingerprint exit 3 with no value; commit-group 10, chain 15, commit: unknown, the commit stays', async () => {
  const d = world();
  d.change();
  const directFingerprint = d.fingerprint();
  const dHead = d.snap().head;
  const dEnv = shasumFailsAfterCommit(d);
  const cg = sh(d.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: directFingerprint, COMMIT_HEAD: dHead, ...dEnv }));
  const dSha = d.git('rev-parse', 'HEAD').trim();
  assert.notEqual(dSha, dHead, 'the commit is there');
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.match(cg.out.trimEnd().split('\n').pop(), new RegExp(`^UNVERIFIED sha=${dSha} `));
  const pr = sh(d.repo, FINGERPRINT, ['--commit', dSha, d.repo, d.pathList], d.env(dEnv));
  assert.equal(pr.code, 3, pr.out + pr.err);
  assert.equal(pr.out, '', 'no fingerprint is printed');

  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...shasumFailsAfterCommit(w) }).done;
  assert.equal(r.code, 15, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, before.head, 'the commit is there');
  assert.match(r.out, new RegExp(`commit-group=10 commit: unknown sha=${sha}; UNVERIFIED sha=${sha} `));
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit, 'unknown');
  assert.equal(rec.attempts[0].commit_sha, sha);
});

test('(ee) a diff-tree failure after the commit: the full sha and UNVERIFIED reach the chain line and the record, next to the git error', async () => {
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const mk = (w) => {
    const shim = join(w.home, 'shim');
    mkdirSync(shim);
    writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$1" = diff-tree ]; then echo "fixture: diff-tree failed" >&2; exit 128; fi\nexec "${real}" "$@"\n`);
    hookExec(join(shim, 'git'));
    return { PATH: `${shim}:${process.env.PATH}` };
  };
  const d = world();
  d.change();
  const directFingerprint = d.fingerprint();
  const dHead = d.snap().head;
  const cg = sh(d.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], d.env({ COMMIT_FINGERPRINT: directFingerprint, COMMIT_HEAD: dHead, ...mk(d) }));
  const dSha = d.git('rev-parse', 'HEAD').trim();
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.equal(cg.out.trimEnd().split('\n').pop(), `UNVERIFIED sha=${dSha} diff-tree ${dSha}`, 'the final stdout line');
  assert.match(cg.err, /fixture: diff-tree failed/, 'the underlying git error is kept');

  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...mk(w) }).done;
  assert.equal(r.code, 15, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.match(r.out.trimEnd(), new RegExp(`commit-group=10 commit: unknown sha=${sha}; UNVERIFIED sha=${sha} diff-tree ${sha}; .*fixture: diff-tree failed`));
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit, 'unknown');
  assert.equal(rec.attempts[0].commit_sha, sha);
});

test('(ff) a LIST operand that looks like an option (a readable file named -n) is read literally, like ./-n', () => {
  const w = world();
  w.change();
  const cwd = join(w.home, 'lists');
  mkdirSync(cwd);
  writeFileSync(join(cwd, '-n'), 'c.sh\na.txt\nb.txt\n');
  const lit = sh(cwd, FINGERPRINT, [w.repo, '-n'], w.env());
  const rel = sh(cwd, FINGERPRINT, [w.repo, './-n'], w.env());
  assert.equal(rel.code, 0, rel.out + rel.err);
  assert.equal(lit.code, 0, lit.out + lit.err);
  assert.equal(lit.out, rel.out);
  assert.equal(lit.out.trim(), w.fingerprint());
});

// A sort shim that writes the first record of its input and then fails (exit 2): a partial output followed by a failing exit.
function partialSort(w) {
  const shim = join(w.home, 'shim-sort');
  mkdirSync(shim);
  const body = [
    '#!/bin/bash',
    'z=0; f=',
    'for a in "$@"; do case "$a" in -z) z=1 ;; -*) ;; *) f=$a ;; esac; done',
    'if [ -n "$f" ]; then exec < "$f"; fi',
    "if [ \"$z\" = 1 ]; then IFS= read -r -d '' x; printf '%s\\0' \"$x\"; else IFS= read -r x; printf '%s\\n' \"$x\"; fi",
    'echo "fixture: sort failed after one record" >&2',
    'exit 2',
    '',
  ];
  writeFileSync(join(shim, 'sort'), body.join('\n'));
  hookExec(join(shim, 'sort'));
  return { PATH: `${shim}:${process.env.PATH}` };
}

test('(gg) a sort that writes one path and exits 2: acceptance-fingerprint.sh exit 3 with no value; through the chain no commit (exit 1 at step 4)', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  const env = partialSort(w);
  const pr = sh(w.repo, FINGERPRINT, [w.repo, w.pathList], w.env(env));
  assert.equal(pr.code, 3, pr.out + pr.err);
  assert.equal(pr.out, '', 'no fingerprint is printed');
  assert.match(pr.err, /acceptance-fingerprint: sort failed \(code 2\)/);

  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...env }).done;
  assert.equal(r.code, 1, r.out + r.err);
  assert.equal(r.out.trimEnd(), line('STOPPED stage=4', 'could not compute fingerprint (exit 3): acceptance-fingerprint: sort failed (code 2)'));
  assert.equal(existsSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate not run');
  assert.deepEqual(w.snap(), before);
});

test('(hh) a chain that dies early after its gate started, with the pid marker withheld and a TERM-resistant gate child: the teardown still ends the gate group', async () => {
  const w = world();
  w.change();
  const groupRecord = join(w.home, 'gate-groups');
  const obs = join(w.home, 'child-pid'); // observation only: read after the teardown, never by it
  // The gate starts a child that ignores TERM, then SIGKILLs its chain, so the chain cannot stop the gate group itself.
  const childBody = `(trap '' TERM; exec sleep 7333) &\necho $! > "${obs}"\nkill -KILL $PPID`;
  await assert.rejects(withTermGate(w, childBody, {}, async () => {}, { marker: false }), /the gate started/);
  assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), true, 'the chain was killed (its own trap never ran)');
  const groups = recordedGroups(groupRecord);
  assert.equal(groups.length, 1, 'the gate recorded its group');
  assert.equal(groupAlive(groups[0]), false, 'the gate group is gone');
  const childPid = Number(readFileSync(obs, 'utf8').trim());
  assert.ok(childPid > 1, 'the gate child was started');
  assert.equal(isAlive(childPid), false, 'the TERM-resistant child is gone');
});

test('(ii) commit-group.sh guarded: a sort that writes one record and exits 2 is exit 10 before git add; no commit, nothing staged', () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  const head = w.snap().head;
  const cg = sh(w.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], w.env({ COMMIT_FINGERPRINT: fingerprint, COMMIT_HEAD: head, ...partialSort(w) }));
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.match(cg.out, /^Could not verify path set \(sort path list, exit 2\)$/m);
  assert.equal(w.snap().head, head, 'no commit');
  assert.equal(w.snap().index, '', 'nothing staged');
});

// A git shim for the commit window. On `git commit` it first records commit-group.sh's process group (its parent leads that group:
// the chain spawns the helper detached), runs the real commit, writes `<mark>/committed`, then either sends TERM to the helper
// (mode term-helper) or waits (mode pause) so the test can interrupt the chain. Every other git call goes to the real git.
function commitShim(w, mode, groupRecord) {
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const shim = join(w.home, 'shim-commit');
  const mark = join(w.home, 'mark');
  mkdirSync(shim);
  mkdirSync(mark);
  const after = mode === 'term-helper' ? 'kill -TERM $PPID' : 'sleep 7334';
  const body = [
    '#!/bin/bash',
    'if [ "$1" = commit ]; then',
    `  echo $PPID >> "${groupRecord}" || exit 97`,
    '  if [ -n "${ACCEPT_TEST_OUTER_LOG:-}" ]; then echo "group $PPID" >> "$ACCEPT_TEST_OUTER_LOG" || exit 97; fi',
    `  "${real}" "$@"; rc=$?`,
    `  : > "${join(mark, 'committed')}"`,
    `  ${after}`,
    '  exit $rc',
    'fi',
    `exec "${real}" "$@"`,
    '',
  ];
  writeFileSync(join(shim, 'git'), body.join('\n'));
  hookExec(join(shim, 'git'));
  return { env: { PATH: `${shim}:${process.env.PATH}` }, mark };
}

const withTimeout = (p, ms) => {
  let timer;
  return Promise.race([p, new Promise((r) => (timer = setTimeout(() => r('timeout'), ms)))]).finally(() => clearTimeout(timer));
};

test('(jj) TERM to commit-group.sh after its real git commit succeeded: the chain reads HEAD back and exits 15 with commit: unknown and the sha in the line and the record', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const groupRecord = join(w.home, 'gate-groups');
  const { env } = commitShim(w, 'term-helper', groupRecord);
  const run = w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ACCEPT_TEST_GROUP_LOG: groupRecord, ...env }, CHAIN, true);
  try {
    const r = await withTimeout(run.done, 60000);
    assert.notEqual(r, 'timeout', 'the chain ended');
    assert.equal(r.code, 15, r.out + r.err);
    const sha = w.git('rev-parse', 'HEAD').trim();
    assert.notEqual(sha, before.head, 'the real commit was made');
    assert.match(r.out.trimEnd(), new RegExp(`^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \\| commit-group=143 commit: unknown sha=${sha}`));
    const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
    assert.equal(rec.attempts[0].commit, 'unknown');
    assert.equal(rec.attempts[0].commit_sha, sha);
    assert.equal(rec.attempts[0].exit, 15);
    assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'lock released');
  } finally {
    await teardownChain(run, 30000, groupRecord);
  }
});

test('(kk) TERM to the chain while the guarded commit is in its window (real commit made, helper still running): the helper group is stopped, the chain exits 143 and its record holds commit: unknown with the sha', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const groupRecord = join(w.home, 'gate-groups');
  const { env, mark } = commitShim(w, 'pause', groupRecord);
  const run = w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ACCEPT_TEST_GROUP_LOG: groupRecord, ...env }, CHAIN, true);
  try {
    for (let i = 0; i < 400 && !existsSync(join(mark, 'committed')) && chainRunning(run); i++) await sleepMs(50);
    assert.equal(existsSync(join(mark, 'committed')), true, 'the real commit ran inside the helper');
    run.child.kill('SIGTERM');
    const r = await withTimeout(run.done, 20000);
    assert.notEqual(r, 'timeout', 'the chain ended after TERM');
    assert.equal(r.code, 143, r.out + r.err);
    const sha = w.git('rev-parse', 'HEAD').trim();
    assert.notEqual(sha, before.head, 'the real commit stays');
    assert.match(r.out.trimEnd(), new RegExp(`\\| interrupted \\(SIGTERM\\); commit: unknown sha=${sha}$`));
    const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
    assert.equal(rec.attempts[0].commit, 'unknown');
    assert.equal(rec.attempts[0].commit_sha, sha);
    assert.equal(rec.attempts[0].exit, 143);
    assert.deepEqual(recordedGroups(groupRecord).filter((g) => groupAlive(g)), [], 'the helper group is gone when the chain has exited');
  } finally {
    await teardownChain(run, 30000, groupRecord);
  }
});

test('(ll) a git output file that cannot be read back after git succeeded (replaced by a directory): acceptance-fingerprint.sh exit 3 with no value, never an absent entry', () => {
  const w = world();
  w.change();
  const tmp = join(w.home, 'tmp');
  mkdirSync(tmp);
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const shim = join(w.home, 'shim-entry');
  mkdirSync(shim);
  // After a real ls-tree wrote the private entry file, the file is replaced by a directory: it opens, but every read fails.
  // One listed path, so the only ls-tree read is the failing one (a failed read taken as "no entry" would print a value).
  const body = ['#!/bin/bash', `if [ "$1" = ls-tree ]; then "${real}" "$@" || exit $?; for f in "${tmp}"/accept-fingerprint.*/entry; do rm -f "$f"; mkdir "$f"; done; exit 0; fi`, `exec "${real}" "$@"`, ''];
  writeFileSync(join(shim, 'git'), body.join('\n'));
  hookExec(join(shim, 'git'));
  const one = join(w.home, 'one.txt');
  writeFileSync(one, 'a.txt\n');
  const r = sh(w.repo, FINGERPRINT, [w.repo, one], w.env({ TMPDIR: tmp, PATH: `${shim}:${process.env.PATH}` }));
  assert.equal(r.code, 3, r.out + r.err);
  assert.equal(r.out, '', 'no fingerprint is printed');
  assert.match(r.err, /acceptance-fingerprint: ls-tree output unreadable/);
});

test('(mm) a gate that exits 1 and leaves its output unreadable is exit 16 (no evidence), never a red gate', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-hidden.sh', 'chmod 000 "$GATE_TMP/gate.out"\nexit 1') }).done;
  assert.equal(r.code, 16, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=5 fixapp cx-job round=1 authority=".*" \| could not read gate output \(EACCES\)/);
  assert.deepEqual(w.snap(), before);
});

// An isolated script set for one test: the chain and the fingerprint script copied into the world, next to a commit-group.sh
// replacement (body), which may call the real helper by its absolute path. The chain resolves its siblings from its own folder.
function isolatedSet(w, body) {
  const set = join(w.home, 'set');
  mkdirSync(set);
  copyFileSync(CHAIN, join(set, 'acceptance-chain.mjs'));
  copyFileSync(FINGERPRINT, join(set, 'acceptance-fingerprint.sh'));
  hookExec(join(set, 'acceptance-fingerprint.sh'));
  writeFileSync(join(set, 'commit-group.sh'), body);
  hookExec(join(set, 'commit-group.sh'));
  return join(set, 'acceptance-chain.mjs');
}

test('(nn) commit-group exit 10 is never taken from its text: after a real commit with an incomplete exit-10 line the chain reads HEAD back: 15, commit: unknown and the observed sha in the line and the record', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  // The real helper commits (its output is dropped); the replacement then reports a bare exit 10 with no uncertainty or sha text.
  const z = isolatedSet(w, ['#!/bin/bash', `"${COMMIT_GROUP}" "$@" > /dev/null 2>&1`, 'echo "Git read failed: fixture"', 'exit 10', ''].join('\n'));
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }, z).done;
  assert.equal(r.code, 15, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, before.head, 'the real commit was made');
  assert.match(r.out.trimEnd(), new RegExp(`^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \\| commit-group=10 commit: unknown sha=${sha}; Git read failed: fixture$`));
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit, 'unknown');
  assert.equal(rec.attempts[0].commit_sha, sha);
});

test('(oo) commit-group.sh guarded: a summary read that fails after a real commit still reports the full sha: exit 10, last line UNVERIFIED sha=<full> log --oneline -1', () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  const head = w.snap().head;
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const flag = join(w.home, 'commit-started');
  const shim = join(w.home, 'shim-log');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$1" = log ] && [ -e "${flag}" ]; then echo "fixture: log failed" >&2; exit 128; fi\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'git'));
  writeFileSync(join(w.repo, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch "${flag}"\n`);
  hookExec(join(w.repo, '.git/hooks/pre-commit'));
  const cg = sh(w.repo, COMMIT_GROUP, [APP, MESSAGE, 'a.txt', 'b.txt', 'c.sh'], w.env({ COMMIT_FINGERPRINT: fingerprint, COMMIT_HEAD: head, PATH: `${shim}:${process.env.PATH}` }));
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, head, 'the commit is there');
  assert.equal(cg.code, 10, cg.out + cg.err);
  assert.equal(cg.out.trimEnd().split('\n').pop(), `UNVERIFIED sha=${sha} log --oneline -1`, 'the final stdout line');
});

test('(pp) a checksum output with a tail after a valid first line is never a fingerprint: acceptance-fingerprint.sh exit 3 with no value', () => {
  const w = world();
  w.change();
  const real = sh(here, 'which', ['shasum'], cleanEnv()).out.trim();
  const shim = join(w.home, 'shim-tail');
  mkdirSync(shim);
  writeFileSync(join(shim, 'shasum'), `#!/bin/bash\n"${real}" "$@" || exit $?\necho "${'0'.repeat(64)}  -"\nexit 0\n`);
  hookExec(join(shim, 'shasum'));
  const r = sh(w.repo, FINGERPRINT, [w.repo, w.pathList], w.env({ PATH: `${shim}:${process.env.PATH}` }));
  assert.equal(r.code, 3, r.out + r.err);
  assert.equal(r.out, '', 'no fingerprint is printed');
  assert.match(r.err, /acceptance-fingerprint: shasum output is not exactly one SHA-256 line/);
});

test('(qq) a TERM that reaches the chain while it reads Git back after a non-definitive helper result is not lost: exit 143 with the readback result', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const z = isolatedSet(w, '#!/bin/bash\necho "fixture: helper stopped before git commit"\nexit 8\n');
  // The chain's first readback call (`git -C <repo> rev-parse --verify -q HEAD`) sends TERM to the chain, its parent, and holds
  // the synchronous read for 0.5 s, so the signal is pending when the read returns.
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const once = join(w.home, 'term-sent');
  const shim = join(w.home, 'shim-rb');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$3" = rev-parse ] && [ "$4" = --verify ] && [ ! -e "${once}" ]; then : > "${once}"; kill -TERM $PPID; sleep 0.5; fi\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'git'));
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), PATH: `${shim}:${process.env.PATH}` }, z).done;
  assert.equal(existsSync(once), true, 'the TERM was sent during the readback');
  assert.equal(r.code, 143, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| interrupted \(SIGTERM\); no commit \(HEAD and branch unchanged\) stage=empty/);
  assert.equal(w.snap().head, before.head, 'no commit');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].exit, 143);
});

test('(rr) a helper exit 0 whose sha line is not a full object ID of the repository (41 hex digits) is not a result: readback, 14, no COMMIT', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const z = isolatedSet(w, `#!/bin/bash\necho "sha=${'a'.repeat(41)}"\nexit 0\n`);
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }, z).done;
  assert.equal(r.code, 14, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| commit-group=0 stage=empty \(missing SHA line\)/);
  assert.equal(w.snap().head, before.head, 'no commit');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit_sha, null, 'no sha recorded');
});

test('(ss) a commit-msg hook that rewrites the subject: the COMMIT line shows the subject of the commit actually made', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  writeFileSync(join(w.repo, '.git/hooks/commit-msg'), '#!/bin/sh\nprintf "rewritten by hook\\n" > "$1"\n');
  hookExec(join(w.repo, '.git/hooks/commit-msg'));
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(w.git('log', '-1', '--format=%s').trim(), 'rewritten by hook', 'the hook rewrote the subject');
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN COMMIT sha=[0-9a-f]{8} fixapp cx-job round=1 authority=".*" \| rewritten by hook$/);
});

test('(tt) a helper exit 0 whose sha line is Git\'s null object ID (all zeros, the right length) is not a result: readback, 14, no COMMIT', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const z = isolatedSet(w, `#!/bin/bash\necho "sha=${'0'.repeat(before.head.length)}"\nexit 0\n`);
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }, z).done;
  assert.equal(r.code, 14, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| commit-group=0 stage=empty \(missing SHA line\)/);
  assert.equal(w.snap().head, before.head, 'no commit');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit_sha, null, 'no sha recorded');
});

test('(uu) a helper exit 9 whose sha line is Git\'s null object ID is not a verified mismatch: readback, 14, no 17', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  const z = isolatedSet(w, `#!/bin/bash\necho "sha=${'0'.repeat(before.head.length)}"\necho "fixture: mismatch"\nexit 9\n`);
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }, z).done;
  assert.equal(r.code, 14, r.out + r.err);
  assert.match(r.out.trimEnd(), /^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \| commit-group=9 /);
  assert.equal(w.snap().head, before.head, 'no commit');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].commit_sha, null, 'no sha recorded');
});

test('(vv) a TERM during the subject read whose git ignores TERM is handled at once: 143 with the readback result, the read group gone', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  // The chain's subject read (`git -C <repo> log -1 --format=%s <sha>`) records its PID, sends TERM to the chain (its parent),
  // ignores TERM itself and holds the read for 13 s.
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const once = join(w.home, 'term-sent');
  const pidf = join(w.home, 'subject-pid');
  const shim = join(w.home, 'shim-subject');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$3" = log ] && [ "$5" = --format=%s ] && [ ! -e "${once}" ]; then : > "${once}"; echo $$ > "${pidf}"; trap '' TERM; kill -TERM $PPID; sleep 13; fi\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'git'));
  const t0 = Date.now();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), PATH: `${shim}:${process.env.PATH}` }).done;
  const took = Date.now() - t0;
  assert.equal(existsSync(once), true, 'the TERM was sent during the subject read');
  assert.equal(r.code, 143, r.out + r.err);
  const sha = w.git('rev-parse', 'HEAD').trim();
  assert.notEqual(sha, before.head, 'the real commit was made');
  assert.match(r.out.trimEnd(), new RegExp(`^ACCEPT CHAIN STOPPED stage=7 fixapp cx-job round=1 authority=".*" \\| interrupted \\(SIGTERM\\).*commit: unknown sha=${sha}`));
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].exit, 143);
  assert.equal(rec.attempts[0].commit, 'unknown');
  assert.equal(rec.attempts[0].commit_sha, sha);
  assert.ok(took < 10000, `the chain ended in ${took} ms, before the 13 s read`);
  const pid = Number(readFileSync(pidf, 'utf8').trim());
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  assert.equal(alive, false, 'the subject read was ended');
});

test('(ww) a pre-gate HEAD read that returns Git\'s null object ID is a git read error before the window: 15, step 7 never published', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const before = w.snap();
  // The chain's own `git -C <repo> rev-parse HEAD` (exactly four arguments) prints the null ID; every other git call is real.
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const shim = join(w.home, 'shim-nullhead');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ $# -eq 4 ] && [ "$3" = rev-parse ] && [ "$4" = HEAD ]; then printf '%s\\n' "${'0'.repeat(before.head.length)}"; exit 0; fi\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'git'));
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), PATH: `${shim}:${process.env.PATH}` }).done;
  assert.equal(r.code, 15, r.out + r.err);
  assert.equal(w.snap().head, before.head, 'no commit');
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.notEqual(rec.attempts[0].last_stage, 7, 'step 7 never published');
  assert.notEqual(rec.attempts[0].state, 'commit started');
  assert.equal(rec.attempts[0].head_before ?? null, null, 'no baseline stored');
});

test('(xx) a subject read whose leader closes normally while a member of its group lives on: the chain ends that group before it exits', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  // The subject read starts a child in its own group with its stdio redirected, records the child's PID, then returns the real
  // subject.
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const pidf = join(w.home, 'member-pid');
  const shim = join(w.home, 'shim-member');
  mkdirSync(shim);
  writeFileSync(join(shim, 'git'), `#!/bin/bash\nif [ "$3" = log ] && [ "$5" = --format=%s ] && [ ! -e "${pidf}" ]; then /bin/sleep 30 > /dev/null 2>&1 < /dev/null & echo $! > "${pidf}"; fi\nexec "${real}" "$@"\n`);
  hookExec(join(shim, 'git'));
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), PATH: `${shim}:${process.env.PATH}` }).done;
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.out.trimEnd().split(' | ').pop(), MESSAGE, 'the real subject');
  const pid = Number(readFileSync(pidf, 'utf8').trim());
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (alive) process.kill(pid, 'SIGKILL');
  assert.equal(alive, false, 'the group member was ended before the chain exited');
});

// A subject read whose group the chain cannot end: a preload in the chain's node makes SIGKILL to exactly the subject read's group
// fail with EPERM (the bounded cleanup's failure path). The git shim, as the read's leader (its PID is the group id), first adds
// `group <pgid>` to the outer record (ACCEPT_TEST_OUTER_LOG, when set) and writes "<group> <member>" to a fixture file, and only
// then leaves the long-lived member in the group, so a runner that cancels the test can still end the group.
// mode hold: the member sleeps 30 s; the read returns the real subject.
// mode term: as hold, and the leader sends TERM to the chain, ignores TERM and holds the read for 13 s.
// mode late: the member sends TERM to the chain after 2 s and exits after 6 s (inside the signal path's own wait, after the first
//            cleanup's 5 s wait has run out); the read returns the real subject.
// end() ends the group from the test process (where SIGKILL is not denied), waits up to 5 s for it to be gone and returns
// { group, alive, gone }: alive = the group was alive when end() began, gone = it was seen gone afterwards.
function stuckSubject(w, mode) {
  const real = sh(here, 'which', ['git'], cleanEnv()).out.trim();
  const ids = join(w.home, 'subject-ids');
  const shim = join(w.home, 'shim-stuck');
  mkdirSync(shim);
  const member = mode === 'late' ? '( /bin/sleep 2; kill -TERM $PPID; /bin/sleep 4 )' : '/bin/sleep 30';
  const hold = mode === 'term' ? "trap '' TERM; kill -TERM $PPID; sleep 13; " : '';
  const body = [
    '#!/bin/bash',
    `if [ "$3" = log ] && [ "$5" = --format=%s ] && [ ! -e "${ids}" ]; then`,
    '  if [ -n "${ACCEPT_TEST_OUTER_LOG:-}" ]; then echo "group $$" >> "$ACCEPT_TEST_OUTER_LOG" || exit 97; fi',
    `  echo $$ > "${ids}.tmp" || exit 97`,
    `  ${member} > /dev/null 2>&1 < /dev/null &`,
    `  echo "$$ $!" > "${ids}.tmp" && mv "${ids}.tmp" "${ids}" || exit 97`,
    `  ${hold}`,
    'fi',
    `exec "${real}" "$@"`,
    '',
  ];
  writeFileSync(join(shim, 'git'), body.join('\n'));
  hookExec(join(shim, 'git'));
  const pre = join(w.home, 'deny-subject-kill.cjs');
  writeFileSync(pre, `const fs = require('node:fs');\nconst kill = process.kill;\nconst f = ${JSON.stringify(ids)};\nconst group = () => { for (const p of [f, f + '.tmp']) { try { return Number(fs.readFileSync(p, 'utf8').trim().split(/\\s+/)[0]); } catch {} } return NaN; };\nprocess.kill = (pid, sig) => {\n  if (sig === 'SIGKILL' && pid < -1 && group() === -pid) throw Object.assign(new Error('fixture SIGKILL denied'), { code: 'EPERM' });\n  return kill.call(process, pid, sig);\n};\n`);
  const extra = { PATH: `${shim}:${process.env.PATH}`, NODE_OPTIONS: `--require=${pre}` };
  const isAlive = (pgid) => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const end = async () => {
    let group = NaN;
    for (const p of [ids, `${ids}.tmp`]) {
      if (Number.isNaN(group) && existsSync(p)) group = Number(readFileSync(p, 'utf8').trim().split(/\s+/)[0]);
    }
    if (!(Number.isInteger(group) && group > 1)) return { group: null, alive: false, gone: true };
    const alive = isAlive(group);
    try {
      process.kill(-group, 'SIGKILL');
    } catch {
      // gone already
    }
    for (let t = Date.now(); isAlive(group) && Date.now() - t < 5000; ) await new Promise((r) => setTimeout(r, 50));
    return { group, alive, gone: !isAlive(group) };
  };
  return { extra, end };
}

test('(yy) a subject group the bounded cleanup cannot end, with a subject longer than the display cap: the line still names the group', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  writeFileSync(join(w.repo, '.git/hooks/commit-msg'), '#!/bin/sh\nprintf "%0350d\\n" 0 > "$1"\n');
  hookExec(join(w.repo, '.git/hooks/commit-msg'));
  const s = stuckSubject(w, 'hold');
  let r;
  let e;
  try {
    r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...s.extra }).done;
  } finally {
    e = await s.end();
  }
  assert.equal(e.gone, true, `the test ended the subject group ${e.group}`);
  assert.equal(e.alive, true, 'the injected failure left the subject group alive when the chain exited');
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(r.out.includes(`subject reader process group is still running pgid=${e.group}`), `the surviving subject group is reported on the line: ${r.out}`);
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.deepEqual(rec.attempts[0].live_groups, [`subject reader process group is still running pgid=${e.group}`]);
});

test('(zz) a TERM during a subject read whose group the bounded cleanup cannot end: 143 and the line still names the group', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const s = stuckSubject(w, 'term');
  let r;
  let e;
  try {
    r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...s.extra }).done;
  } finally {
    e = await s.end();
  }
  assert.equal(e.gone, true, `the test ended the subject group ${e.group}`);
  assert.equal(e.alive, true, 'the injected failure left the subject group alive when the chain exited');
  assert.equal(r.code, 143, r.out + r.err);
  assert.match(r.out, /commit: unknown sha=[0-9a-f]{40}/);
  assert.ok(r.out.includes(`subject reader process group is still running pgid=${e.group}`), `the surviving subject group is reported on the interrupt line: ${r.out}`);
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.deepEqual(rec.attempts[0].live_groups, [`subject reader process group is still running pgid=${e.group}`]);
});

test('(za) a subject group that outlives the first cleanup wait but ends during the signal path\'s wait: 143 without a live-group note', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const s = stuckSubject(w, 'late');
  let r;
  let e;
  try {
    r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK), ...s.extra }).done;
  } finally {
    e = await s.end();
  }
  assert.equal(e.gone, true, `the subject group ${e.group} is gone`);
  assert.equal(e.alive, false, 'the subject group had ended by itself before the chain exited');
  assert.equal(r.code, 143, r.out + r.err);
  assert.match(r.out, /interrupted \(SIGTERM\).*commit: unknown sha=[0-9a-f]{40}/);
  assert.equal(r.out.includes('subject reader process group is still running'), false, `no live-group note for a group seen gone at the last look: ${r.out}`);
  const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts[0].live_groups, undefined);
  assert.equal(rec.attempts[0].exit, 143);
});

// A second app repo in the same HOME (same logs, locks and review): the base commit and delivery of world()'s repo.
function secondRepo(w, appName) {
  const repo = join(w.proj, appName);
  mkdirSync(join(repo, 'expo'), { recursive: true });
  const g = (...args) => {
    const r = sh(repo, 'git', args, w.env());
    assert.equal(r.code, 0, `git ${args.join(' ')} failed: ${r.err}`);
    return r.out;
  };
  g('init', '-q');
  g('config', 'user.name', 'Test');
  g('config', 'user.email', 'test@example.com');
  g('config', 'commit.gpgsign', 'false');
  g('config', 'core.filemode', 'true');
  writeFileSync(join(repo, 'expo/package.json'), '{}\n');
  writeFileSync(join(repo, 'a.txt'), 'a1\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  writeFileSync(join(repo, 'a.txt'), 'a2\n');
  const pathList = join(w.home, `list-${appName}.txt`);
  writeFileSync(pathList, 'a.txt\n');
  const r = sh(repo, FINGERPRINT, [repo, pathList], w.env());
  assert.equal(r.code, 0, `acceptance-fingerprint: ${r.err}`);
  return { repo, git: g, pathList, fingerprint: r.out.trim() };
}

test('(zb) one review over two repos: each repo commits through its own run (lock, record and gate folder keyed by NAME, ROUND and repo)', async () => {
  const w = world();
  const other = 'fixapp-two';
  const two = secondRepo(w, other);
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ directive: `review directive\n- ${APP}\nfingerprint[${APP}]: ${fingerprint}\n- ${other}\nfingerprint[${other}]: ${two.fingerprint}\n` });
  const gate = w.gate('gate-ok.sh', GATE_OK);
  const before = w.snap();
  const r1 = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: gate, COMMIT_SIGNATURE: SIG }).done;
  assert.equal(r1.code, 0, r1.out + r1.err);
  const twoBefore = two.git('rev-parse', 'HEAD').trim();
  const args2 = ['--authority', AUTHORITY, '--fingerprint', two.fingerprint, '--message', MESSAGE, other, NAME, '1', two.pathList];
  const r2 = await w.run(args2, { ACCEPT_NARROW_GATE: gate, COMMIT_SIGNATURE: SIG }).done;
  assert.equal(r2.code, 0, 'the second repo is not refused by the first repo\'s finished run: ' + r2.out + r2.err);
  assert.equal(w.git('rev-list', '--count', `${before.head}..HEAD`).trim(), '1');
  assert.equal(two.git('rev-list', '--count', `${twoBefore}..HEAD`).trim(), '1');
  assert.equal(two.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim(), 'a.txt');
  for (const app of [APP, other]) {
    const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', app, `${NAME}-t1.json`), 'utf8'));
    assert.equal(rec.app, app);
    assert.equal(rec.attempts.length, 1);
    assert.equal(rec.attempts[0].gate_dir, join(w.logs, 'accept-chain', app, `${NAME}-t1-1`));
    assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', app, `${NAME}-t1`)), false, `${app}: lock released`);
  }
  assert.equal(existsSync(join(w.logs, `accept-${NAME}-t1.json`)), false, 'no record under the earlier NAME+ROUND key');
  // The same repo again after its commit step: refused from its own record, as before.
  const r3 = await w.run(args2, { ACCEPT_NARROW_GATE: gate }).done;
  assert.equal(r3.code, 1);
  assert.match(r3.out, /a previous attempt started the commit step: .*accept-chain\/fixapp-two\/cx-job-t1\.json/);
});

test('(zc) a record of the earlier NAME+ROUND format: an attempt that reached the commit step refuses every repo; an earlier stop does not; unreadable refuses', async () => {
  const gateFor = (w) => w.gate('gate-ok.sh', GATE_OK);
  const legacyRecord = (w, body) => writeFileSync(join(w.logs, `accept-${NAME}-t1.json`), body);

  const committed = world();
  committed.change();
  const fp1 = committed.fingerprint();
  committed.review({ fingerprint: fp1 });
  const oldBody = JSON.stringify({ name: NAME, round: 1, attempts: [{ no: 1, last_stage: 7, state: 'committed' }] });
  legacyRecord(committed, oldBody);
  const before1 = committed.snap();
  const r1 = await committed.run(committed.args({ fingerprint: fp1 }), { ACCEPT_NARROW_GATE: gateFor(committed) }).done;
  assert.equal(r1.code, 1, r1.out + r1.err);
  assert.match(r1.out, /a previous attempt started the commit step: .*accept-cx-job-t1\.json \(earlier format: its repo is not recorded\)/);
  assert.deepEqual(committed.snap(), before1);
  assert.equal(readFileSync(join(committed.logs, `accept-${NAME}-t1.json`), 'utf8'), oldBody, 'the earlier record is left as it was');
  assert.equal(existsSync(join(committed.logs, 'accept-chain', APP, `${NAME}-t1-1`)), false, 'gate not run');
  assert.equal(existsSync(join(committed.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'lock released');

  const stopped = world();
  stopped.change();
  const fp2 = stopped.fingerprint();
  stopped.review({ fingerprint: fp2 });
  const earlyBody = JSON.stringify({ name: NAME, round: 1, attempts: [{ no: 1, last_stage: 5, state: 'stopped' }] });
  legacyRecord(stopped, earlyBody);
  const r2 = await stopped.run(stopped.args({ fingerprint: fp2 }), { ACCEPT_NARROW_GATE: gateFor(stopped), COMMIT_SIGNATURE: SIG }).done;
  assert.equal(r2.code, 0, r2.out + r2.err);
  assert.equal(readFileSync(join(stopped.logs, `accept-${NAME}-t1.json`), 'utf8'), earlyBody, 'the earlier record is left as it was');
  const rec = JSON.parse(readFileSync(join(stopped.logs, 'accept-chain', APP, `${NAME}-t1.json`), 'utf8'));
  assert.equal(rec.attempts.length, 1);

  const broken = world();
  broken.change();
  const fp3 = broken.fingerprint();
  broken.review({ fingerprint: fp3 });
  legacyRecord(broken, '{not json');
  const before3 = broken.snap();
  const r3 = await broken.run(broken.args({ fingerprint: fp3 }), { ACCEPT_NARROW_GATE: gateFor(broken) }).done;
  assert.equal(r3.code, 1);
  assert.match(r3.out, /could not read run record: .*accept-cx-job-t1\.json/);
  assert.deepEqual(broken.snap(), before3);
});

test('(zd) a lock of the earlier NAME+ROUND format: exit 9 LOCK HELD naming it, left in place, nothing runs', async () => {
  const w = world();
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint });
  const lock = join(w.inflight, 'locks', `accept-${NAME}-t1`);
  mkdirSync(lock);
  writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
  const before = w.snap();
  const r = await w.run(w.args({ fingerprint }), { ACCEPT_NARROW_GATE: w.gate('gate-ok.sh', GATE_OK) }).done;
  assert.equal(r.code, 9, r.out + r.err);
  assert.match(r.out.trimEnd(), new RegExp(`\\| LOCK HELD ${lock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} pid=${process.pid} live$`));
  assert.equal(existsSync(lock), true, 'the earlier lock is left in place');
  assert.equal(existsSync(join(w.inflight, 'locks', 'accept-chain', APP, `${NAME}-t1`)), false, 'no new lock taken');
  assert.deepEqual(w.snap(), before);
});

test('(ze) every NAME, ROUND and repo has its own paths: two runs whose `<NAME>-t<ROUND>-<APP>` text is the same both commit, and a run never opens an earlier-format record whose `<NAME>-t<ROUND>` text equals it', async () => {
  const w = world();
  const gate = w.gate('gate-ok.sh', GATE_OK);
  // Run A (NAME, 1, x-t1-fixapp) and run B (cx-job-t1-x, 1, fixapp) both join to `cx-job-t1-x-t1-fixapp`.
  const appA = `x-t1-${APP}`;
  const nameB = `${NAME}-t1-x`;
  // Run C (NAME, 1, y-t2) joins to `cx-job-t1-y-t2`, the key of the earlier-format run (cx-job-t1-y, 2), stopped before its commit.
  const appC = 'y-t2';
  const legacyC = join(w.logs, `accept-${NAME}-t1-y-t2.json`);
  const legacyBody = JSON.stringify({ name: `${NAME}-t1-y`, round: 2, attempts: [{ no: 1, last_stage: 5, state: 'stopped' }] });
  writeFileSync(legacyC, legacyBody);
  const a = secondRepo(w, appA);
  const c = secondRepo(w, appC);
  w.review({ directive: `review directive\n- ${appA}\nfingerprint[${appA}]: ${a.fingerprint}\n- ${appC}\nfingerprint[${appC}]: ${c.fingerprint}\n` });
  const runIn = (repo, app) => w.run(['--authority', AUTHORITY, '--fingerprint', repo.fingerprint, '--message', MESSAGE, app, NAME, '1', repo.pathList], { ACCEPT_NARROW_GATE: gate, COMMIT_SIGNATURE: SIG }).done;
  const rA = await runIn(a, appA);
  assert.equal(rA.code, 0, rA.out + rA.err);
  w.change();
  const fingerprint = w.fingerprint();
  w.review({ fingerprint, name: nameB });
  const before = w.snap();
  const rB = await w.run(w.args({ fingerprint, name: nameB }), { ACCEPT_NARROW_GATE: gate, COMMIT_SIGNATURE: SIG }).done;
  assert.equal(rB.code, 0, 'run B is not refused by run A\'s record: ' + rB.out + rB.err);
  assert.equal(w.git('rev-list', '--count', `${before.head}..HEAD`).trim(), '1');
  const rC = await runIn(c, appC);
  assert.equal(rC.code, 0, rC.out + rC.err);
  assert.equal(readFileSync(legacyC, 'utf8'), legacyBody, 'the earlier-format record is left as it was');
  for (const [app, name] of [[appA, NAME], [APP, nameB], [appC, NAME]]) {
    const rec = JSON.parse(readFileSync(join(w.logs, 'accept-chain', app, `${name}-t1.json`), 'utf8'));
    assert.deepEqual([rec.name, rec.app, rec.attempts.length, rec.attempts[0].last_stage], [name, app, 1, 7], `${app} ${name}: its own record`);
  }
});
