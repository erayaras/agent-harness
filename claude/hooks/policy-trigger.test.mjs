import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measurementHost, readKind } from '../../scripts/measurements.mjs';

// POLICY_TEST_SCRIPT / POLICY_TEST_TABLE let a red run point at a deliberately broken copy.
const here = dirname(fileURLToPath(import.meta.url));
const script = process.env.POLICY_TEST_SCRIPT ?? join(here, 'policy-trigger.mjs');
const table = process.env.POLICY_TEST_TABLE ?? join(here, '..', 'policy', 'triggers.json');
const SID = 'sess-0001-abcdef';

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'policy-hook-'));
  const measurements = join(home, 'measurements');
  mkdirSync(measurements);
  writeFileSync(join(measurements, 'machines.json'), JSON.stringify({ [measurementHost()]: 'mbp' }));
  mkdirSync(join(measurements, 'schemas'));
  copyFileSync(join(process.env.MEASUREMENTS_TEST_SCHEMAS ?? join(homedir(), 'Projects/measurements/schemas'), 'policy-ledger.schema.json'),
    join(measurements, 'schemas/policy-ledger.schema.json'));
  const skills = join(home, 'Projects/agent-config/claude/plugin/fleet-policy/skills');
  const policy = join(home, 'Projects/agent-config/claude/policy');
  for (const s of ['deletion', 'git-commit-push', 'simulators']) {
    mkdirSync(join(skills, s, 'reference'), { recursive: true });
    writeFileSync(join(skills, s, 'SKILL.md'), '# x\n');
  }
  writeFileSync(join(skills, 'deletion/reference/in-flight.md'), '# x\n');
  mkdirSync(join(skills, 'performance'));
  copyFileSync(join(here, '../plugin/fleet-policy/skills/performance/SKILL.md'), join(skills, 'performance/SKILL.md'));
  mkdirSync(join(policy, 'role-fix-implementer'), { recursive: true });
  writeFileSync(join(policy, 'role-fix-implementer/role-fix-implementer.md'), '# x\n');
  return { home, skills, policy, measurements, ledger: join(measurements, 'policy-ledger/mbp.tsv'),
    state: join(home, '.local/state/claude-policy', SID) };
}

const env = (e) => ({ PATH: process.env.PATH, HOME: e.home, POLICY_TRIGGERS: e.table ?? table, MEASUREMENTS_DIR: e.measurements,
  MEASUREMENTS_IO_STATE: join(e.home, 'io-state'), MEASUREMENT_JOB_ID: 'fixture-job' });
function invoke(e, payload) {
  const r = spawnSync(process.execPath, [script], { input: JSON.stringify({ session_id: SID, ...payload }), encoding: 'utf8', env: env(e) });
  assert.equal(r.status, 0, r.stderr);
  return r;
}
const run = (e, payload) => JSON.parse(invoke(e, payload).stdout || 'null');
const bash = (command, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...extra });
const readDone = (file_path, extra = {}) => ({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path }, ...extra });
const decision = (o) => o?.hookSpecificOutput?.permissionDecision ?? null;

test('a deletion is refused once while deletion is unread, then passes on retry', () => {
  const e = setup();
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), 'deny');
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), null);
  // the topic stays refused-once for the context: another deletion call passes too
  assert.equal(decision(run(e, bash('rm -f /tmp/y'))), null);
});

test('a completed whole read of the router lets the deletion pass without a refusal', () => {
  const e = setup();
  run(e, readDone(join(e.skills, 'deletion/SKILL.md')));
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), null);
});

test('a read that is only attempted or only partial does not count', () => {
  const e = setup();
  run(e, { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: join(e.skills, 'deletion/SKILL.md') } });
  run(e, readDone(join(e.skills, 'deletion/SKILL.md'), { tool_input: { file_path: join(e.skills, 'deletion/SKILL.md'), limit: 1 } }));
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), 'deny');
});

test('a reference file does not count as reading its router', () => {
  const e = setup();
  run(e, readDone(join(e.skills, 'deletion/reference/in-flight.md')));
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), 'deny');
});

test('a subagent does not inherit what the main session read', () => {
  const e = setup();
  run(e, readDone(join(e.skills, 'git-commit-push/SKILL.md')));
  assert.equal(decision(run(e, bash('git push origin main'))), null);
  assert.equal(decision(run(e, bash('git push origin main', { agent_id: 'a1', agent_type: 'policy-implementer' }))), 'deny');
});

test('the review-fix summary stands in for the deletion topic', () => {
  const e = setup();
  const sub = { agent_id: 'f1', agent_type: 'policy-implementer' };
  run(e, { ...readDone(join(e.policy, 'role-fix-implementer/role-fix-implementer.md')), ...sub });
  assert.equal(decision(run(e, bash('rm -f src/a.test.ts', sub))), null);
});

test('compaction forgets loaded documents, so the refusal comes back', () => {
  const e = setup();
  run(e, readDone(join(e.skills, 'deletion/SKILL.md')));
  run(e, { hook_event_name: 'SessionStart', source: 'compact' });
  assert.equal(decision(run(e, bash('rm -rf build'))), 'deny');
});

test('a live change is refused once per agent, even with every document loaded and after compaction', () => {
  const e = setup();
  assert.equal(decision(run(e, bash('sbops example-app db:apply live'))), 'deny');
  assert.equal(decision(run(e, bash('sbops example-app db:apply live'))), null);
  run(e, { hook_event_name: 'SessionStart', source: 'compact' });
  assert.equal(decision(run(e, bash('sbops example-app db:apply live'))), null);
});

test('parallel calls of one agent refuse the same trigger only once', async () => {
  const e = setup();
  const one = () =>
    new Promise((ok) => {
      const p = spawn(process.execPath, [script], { env: env(e) });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.on('close', () => ok(out));
      p.stdin.end(JSON.stringify({ session_id: SID, ...bash('rm -f /tmp/x') }));
    });
  const outs = await Promise.all(Array.from({ length: 16 }, one));
  assert.equal(outs.filter((o) => o.includes('"deny"')).length, 1);
});

test('unreadable state never refuses: the hook stays silent', () => {
  const e = setup();
  mkdirSync(e.state, { recursive: true });
  writeFileSync(join(e.state, 'main.loaded'), 'not a folder');
  assert.equal(run(e, bash('rm -f /tmp/x')), null);
});

test('a note names the document once per agent and the ledger records it', () => {
  const e = setup();
  const command = bash('git commit -m "fix"');
  const first = run(e, command);
  assert.match(first.hookSpecificOutput.additionalContext, /git-commit-push\/SKILL\.md/);
  assert.equal(run(e, command), null);
  const rows = readKind('policy-ledger', { root: e.measurements, strict: true });
  assert.equal(rows.filter(r => r.file_machine === 'mbp' && r.event === 'note').length, 1);
});

for (const [name, payloads] of [
  ['screen-motion.sh record', [bash('./claude/delegation/screen-motion.sh record phone "/tmp/run $tag" transition 6')]],
  ['screen-motion.sh cold', [bash('~/.claude/delegation/screen-motion.sh cold com.example.app "/tmp/run $tag" cold')]],
  ['screen-motion.sh analyse', [bash('./claude/delegation/screen-motion.sh analyse "/tmp/run $tag.mov"')]],
  ['android-fps.sh', [bash('./claude/delegation/android-fps.sh com.example.app surface')]],
  ['app performance record', ['Write', 'Edit'].map(tool_name => ({
    hook_event_name: 'PreToolUse', tool_name, tool_input: { file_path: '/tmp/Example App/docs/performance.md' },
  }))],
]) {
  test(`the performance reminder covers ${name}`, t => {
    for (const payload of payloads) {
      const e = setup();
      t.after(() => rmSync(e.home, { recursive: true, force: true }));
      const result = run(e, payload);
      assert.equal(decision(result), null);
      const context = result?.hookSpecificOutput?.additionalContext ?? '';
      assert.ok(context.includes(join(e.skills, 'performance/SKILL.md')), context || 'No reminder was emitted');
    }
  });
}

for (const [name, command, policy] of [
  ['the Android install dialog focus check', '~/.claude/delegation/screen-motion.sh focus com.miui.securitycenter/com.miui.permcenter.install.AdbInstallActivity'],
  ['generic simulator video capture', 'xcrun simctl io A4C55EAA-5975-43F2-9752-D2874F21C8CD recordVideo "/tmp/run $tag.mov"', 'simulators'],
]) {
  test(`the performance reminder skips ${name}`, t => {
    const e = setup();
    t.after(() => rmSync(e.home, { recursive: true, force: true }));
    if (policy) run(e, readDone(join(e.skills, policy, 'SKILL.md')));
    const result = run(e, bash(command));
    assert.equal(decision(result), null);
    assert.doesNotMatch(result?.hookSpecificOutput?.additionalContext ?? '', /performance\/SKILL\.md/);
  });
}

test('policy measurement failures preserve refusal and retry across all history formats', async t => {
  for (const format of ['old-only', 'mixed', 'jsonl-only']) await t.test(format, t => {
    const good = setup(), failed = setup();
    t.after(() => { for (const e of [good, failed]) rmSync(e.home, { recursive: true, force: true }); });
    for (const e of [good, failed]) {
      const rootId = createHash('sha256').update(realpathSync(e.measurements)).digest('hex');
      const markers = join(env(e).MEASUREMENTS_IO_STATE, rootId, 'markers/policy-ledger');
      const marker = join(markers, 'mbp.json');
      const jsonl = () => writeFileSync(marker, JSON.stringify({ mode: 'jsonl', writer_generation: 1, switched_at: '2026-11-14T10:00:00.000Z', legacy: null }));
      mkdirSync(markers, { recursive: true });
      const start = { hook_event_name: 'SessionStart', source: 'startup' };
      if (format === 'jsonl-only') jsonl();
      assert.equal(invoke(e, start).stderr, '');
      if (format !== 'jsonl-only') {
        const [legacy] = readKind('policy-ledger', { root: e.measurements, strict: true });
        assert.equal(readFileSync(e.ledger, 'utf8'), `mbp\t${legacy.occurred_at}\t${SID.slice(0, 8)}\tmain\tmain\tsession-start\t\tstartup\t\n`);
      }
      if (format === 'mixed') { jsonl(); assert.equal(invoke(e, start).stderr, ''); }
      const history = readKind('policy-ledger', { root: e.measurements, strict: true });
      assert.equal(history.length, format === 'mixed' ? 2 : 1);
      assert.equal(history.at(-1).session_id, format === 'old-only' ? null : SID);
      assert.equal(history.at(-1).job_id, format === 'old-only' ? null : 'fixture-job');
      if (e === failed) writeFileSync(marker, '{}');
    }
    const command = bash('rm -f /tmp/x');
    const expected = invoke(good, command);
    const actual = invoke(failed, command);
    assert.equal(actual.stdout.replace(failed.home, '<fixture>'), expected.stdout.replace(good.home, '<fixture>'));
    assert.equal(decision(JSON.parse(actual.stdout)), 'deny');
    assert.match(actual.stderr, /policy measurement: .*Marker keys/);
    assert.equal(invoke(failed, command).stdout, invoke(good, command).stdout);
  });
});

test('the first simulator command is refused until the simulator policy has been read or the command is retried', () => {
  const command = bash('xcrun simctl list devices');
  const e = setup();
  const first = run(e, command);
  assert.equal(decision(first), 'deny');
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /simulators\/SKILL\.md/);
  assert.equal(run(e, command), null);

  const loaded = setup();
  run(loaded, readDone(join(loaded.skills, 'simulators/SKILL.md')));
  assert.equal(run(loaded, command), null);
});

test('writing a rule file names rule-change, through every supported spelling; other files do not', () => {
  const edit = (file_path) => ({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path } });
  const notes = (rel) => {
    const e = setup();
    const ctx = run(e, edit(join(e.home, rel)))?.hookSpecificOutput?.additionalContext ?? '';
    return /rule-change/.test(ctx);
  };
  const rule = [
    'Projects/agent-config/claude/policy/main-core.md',
    'Projects/agent-config/claude/delegation/orchestrator-rules.md',
    '.claude/delegation/orchestrator-rules.md',
    'Projects/agent-config/claude/CLAUDE.md',
    'Projects/agent-config/codex/AGENTS.md',
    'Projects/agent-config/codex/next/AGENTS.direct-use.md',
    'Projects/skills/mobile-auth-bootstrap/SKILL.md',
    '.claude/skills/mobile-auth-bootstrap/SKILL.md',
    '.codex/skills/mobile-auth-bootstrap/SKILL.md',
    'Projects/example-app/AGENTS.md',
    'Projects/example-app/docs/product-decisions.md',
    '.claude/projects/-Users-x-Projects/memory/a.md',
    '.codex/memories/a.md',
  ];
  const other = [
    'Projects/agent-config/codex/config.toml',
    'Projects/agent-config/claude/delegation/gate-shared.sh',
    'Projects/example-app/src/index.ts',
    'Projects/follow-ups/todo-autonomous.md',
  ];
  assert.deepEqual(rule.filter((r) => !notes(r)), []);
  assert.deepEqual(other.filter((r) => notes(r)), []);
});

test('a broken table never blocks: no output and exit 0', () => {
  const e = setup();
  const bad = join(e.home, 'bad.json');
  writeFileSync(bad, '{');
  chmodSync(bad, 0o644);
  const r = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ session_id: 's', ...bash('rm -rf /') }),
    encoding: 'utf8',
    env: { ...env(e), POLICY_TRIGGERS: bad },
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

// The guarded triggers through the real hook: a refusal (or the commit note) for every spelling of an
// action, and also for a mention, --help or --dry-run (closed-safe); nothing for a command that names none
// of the words. Each case starts from fresh state.
test('guarded triggers match every spelling of an action, mentions included', () => {
  const guarded = new Set(['delete', 'git-push-or-discard', 'live-mutation', 'git-commit']);
  const hit = (payload) => {
    const e = setup();
    run(e, payload);
    const rows = readKind('policy-ledger', { root: e.measurements, strict: true });
    return rows.filter(r => ['deny', 'note'].includes(r.event) && guarded.has(r.trigger)).map(r => r.trigger);
  };
  const cases = {
    // actions, in many spellings
    'rm -f /tmp/x': 'delete', 'cd a && rm -rf b': 'delete', 'FOO=1 rm x': 'delete', '/opt/local/bin/rm -f x': 'delete',
    'rm -- --help': 'delete', "bash -c 'rm -f x'": 'delete', 'echo "$(rm -f x)"': 'delete', "bash <<'EOF'\nrm -rf build\nEOF": 'delete',
    'find . -name x -delete': 'delete', 'git -C /tmp/s worktree remove s': 'delete', 'git branch -D x': 'delete',
    'xcrun simctl erase all': 'delete', 'adb -s X uninstall com.erayaras.x': 'delete', "adb shell 'pm clear com.erayaras.x'": 'delete',
    'bash "$HOME/my tools/inflight-delete.sh" --jobs x': 'delete', 'brew cleanup': 'delete',
    '~/.claude/delegation/inflight-sweep.sh --delete': 'delete',
    'git push origin HEAD': 'git-push-or-discard', '/usr/bin/git --no-optional-locks push': 'git-push-or-discard',
    "git -C '/tmp/R&D' push": 'git-push-or-discard', "git -C '/tmp/R&D' restore --staged a.ts": 'git-push-or-discard',
    'git pu\\\nsh origin HEAD': 'git-push-or-discard', 'git "pu"sh': 'git-push-or-discard', 'git p\\ush': 'git-push-or-discard',
    'git checkout -- a.ts': 'git-push-or-discard', 'git reset --hard HEAD': 'git-push-or-discard',
    'git switch --discard-changes main': 'git-push-or-discard', 'git switch -f main': 'git-push-or-discard',
    'git stash push -m x': 'git-push-or-discard', "bash -c \"git -C '/a b' push\"": 'git-push-or-discard',
    'eas submit -p ios': 'live-mutation', 'eas build --auto-sub\\\nmit -p ios': 'live-mutation', 'sbops food db:apply live': 'live-mutation',
    'git commit -m "fix x"': 'git-commit',
    "git $'\\560ush'": 'git-push-or-discard', "git $'pu\\0'sh": 'git-push-or-discard', "printf $'\\U110000'; rm x": 'delete',
    'echo a\\\\\nrm -f x': 'delete', "git $'\\x70ush'": 'git-push-or-discard', "$'\\162m' -f x": 'delete',
    'git checkout -f main': 'git-push-or-discard', 'git checkout .': 'git-push-or-discard', 'git switch -qf main': 'git-push-or-discard',
    'git tag -d v1': 'delete', 'rsync -a --delete a/ b/': 'delete', 'git checkout -b feature': '', 'git switch -c fix-login': '',
    // mentions and informational modes: refused too (closed-safe)
    "printf '%s' 'example; rm scratch.txt'": 'delete', 'rg -n "rm " .': 'delete', 'rm --help': 'delete',
    'git push --dry-run': 'git-push-or-discard', 'git log --grep push': 'git-push-or-discard', 'eas submit --help': 'live-mutation',
    // none of the words
    'git status': '', 'git log --oneline': '', 'git checkout main': '', 'git switch main': '', 'git branch --list': '',
    'sbops food db:read stage q.sql': '', 'ls -la': '', 'npm run typecheck': '',
  };
  for (const [c, want] of Object.entries(cases)) {
    const ids = hit(bash(c));
    assert.ok(want ? ids.includes(want) : ids.length === 0, `${JSON.stringify(c)} -> [${ids}] (want ${want || 'none'})`);
  }
  const tools = {
    'mcp__revenuecat_example-app__publish_paywall': true, 'mcp__revenuecat_otherapp__archive_product': true,
    'mcp__revenuecat_example-app__grant_customer_entitlement': true, 'mcp__revenuecat_example-app__submit_product_feedback': true,
    'mcp__revenuecat_example-app__some_new_tool': true, 'mcp__revenuecat_example-app__get_some_new_thing': true,
    'mcp__revenuecat_example-app__list_some_new_things': true, 'mcp__revenuecat_example-app__list_products': false,
    'mcp__revenuecat_sample_app__validate_app_credentials': false, 'mcp__revenuecat_sample_app__refresh_ad_units': true,
    'mcp__revenuecat_sample_app__preview_audience': false, 'mcp__revenuecat_otherapp__render_paywall_screenshot': false,
    'mcp__revenuecat_otherapp__get_customer': false,
    'mcp__revenuecat_example-app-stage__publish_paywall': false, 'mcp__revenuecat_sample_app_stage__archive_product': false,
  };
  for (const [n, want] of Object.entries(tools)) {
    const ids = hit({ hook_event_name: 'PreToolUse', tool_name: n, tool_input: {} });
    assert.equal(ids.includes('live-mutation'), want, n);
  }
});

test('parallel calls touching two unread topics get one refusal', async () => {
  for (let round = 0; round < 6; round++) {
    const e = setup();
    const one = () =>
      new Promise((ok) => {
        const p = spawn(process.execPath, [script], { env: env(e) });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => ok(out));
        p.stdin.end(JSON.stringify({ session_id: SID, ...bash("printf '%s' 'notes: rm x; git push'") }));
      });
    const outs = await Promise.all(Array.from({ length: 8 }, one));
    assert.equal(outs.filter((o) => o.includes('"deny"')).length, 1, `round ${round}`);
  }
});

test('parallel calls with different input sharing one unread topic refuse it once', async () => {
  for (let round = 0; round < 6; round++) {
    const e = setup();
    const one = (i) =>
      new Promise((ok) => {
        const p = spawn(process.execPath, [script], { env: env(e) });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('close', () => ok(out));
        p.stdin.end(JSON.stringify({ session_id: SID, ...bash(`rm scratch-${i}.txt`) }));
      });
    const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => one(i)));
    assert.equal(outs.filter((o) => o.includes('"deny"')).length, 1, `round ${round}`);
  }
});

test('one call touching two unread topics is refused once, naming both', () => {
  const e = setup();
  const both = bash("printf '%s' 'notes: rm x; git push'");
  const first = run(e, both);
  assert.equal(decision(first), 'deny');
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /deletion\/SKILL\.md/);
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /git-commit-push\/SKILL\.md/);
  assert.equal(decision(run(e, both)), null);
});

test('literal text is refused once per context: again after compaction until the topic is read again', () => {
  const e = setup();
  const literal = bash("printf '%s' 'example; rm scratch.txt'");
  const router = join(e.skills, 'deletion/SKILL.md');
  assert.equal(decision(run(e, literal)), 'deny');
  run(e, readDone(router));
  assert.equal(decision(run(e, literal)), null);
  for (const source of ['compact', 'clear']) {
    run(e, { hook_event_name: 'SessionStart', source });
    assert.equal(decision(run(e, literal)), 'deny', source);
    assert.equal(decision(run(e, literal)), null, source);
  }
});

test('the start note keeps the main role for a supervisor and sends only a lane elsewhere', () => {
  const e = setup();
  mkdirSync(join(e.policy, 'role-main-session'), { recursive: true });
  writeFileSync(join(e.policy, 'role-main-session/role-main-session.md'), '# x\n');
  const note = run(e, { hook_event_name: 'SessionStart', source: 'startup' }).hookSpecificOutput.additionalContext;
  assert.match(note, /role-main-session\.md, and the one mode document/);
  assert.match(note, /mode-autonomous-supervision\.md \(when you supervise/);
  assert.match(note, /A lane \(side session\): read [^ ]*lane-brief\.md instead of all of these\./);
  assert.doesNotMatch(note, /supervision\.md instead/);
  assert.match(note, /implementer: also read [^ ]*role-implementer\.md\./);
});

// The fleet app contract: an app repo is a git checkout whose AGENTS.md imports the shared file.
const IMPORT = '@~/Projects/skills/expo-project-bootstrap/assets/AGENTS.md';
function repoAt(dir, agents) {
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, 'AGENTS.md'), agents);
  return dir;
}
function appSetup() {
  const e = setup();
  const skillsRepo = repoAt(join(e.home, 'Projects/skills'), 'Skills repo. The app contract is `expo-project-bootstrap/assets/AGENTS.md`.\n');
  const contract = join(skillsRepo, 'expo-project-bootstrap/assets/AGENTS.md');
  mkdirSync(dirname(contract), { recursive: true });
  writeFileSync(contract, `# Every change\nImported by each app as ${IMPORT}\n`);
  const repo = repoAt(join(e.home, 'Projects/some-app'), `# Some app\nRead the shared fleet rules first: ~/Projects/skills/expo-project-bootstrap/assets/AGENTS.md\n${IMPORT}\n`);
  mkdirSync(join(repo, 'expo/src'), { recursive: true });
  const other = repoAt(join(e.home, 'Projects/other-repo'), '# no app contract\n');
  const foundation = repoAt(join(e.home, 'Projects/foundation'), 'The rules are in `~/Projects/skills/expo-project-bootstrap/assets/AGENTS.md` › Every change.\n');
  return { ...e, contract, repo, other, foundation, skillsRepo };
}
const startNote = (e, cwd) => run(e, { hook_event_name: 'SessionStart', source: 'startup', cwd }).hookSpecificOutput.additionalContext;
const edit = (file_path, extra = {}) => ({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: { file_path, old_string: 'a', new_string: 'b' }, ...extra });
const note = (o) => o?.hookSpecificOutput?.additionalContext ?? '';

test('the start note names the app contract only in a folder of a fleet app repo', () => {
  const e = appSetup();
  assert.ok(startNote(e, join(e.repo, 'expo/src')).includes(`also read ${e.contract}`));
  assert.ok(!startNote(e, e.other).includes(e.contract));
  assert.ok(!startNote(e, e.home).includes(e.contract));
});

test('the first edit in an app repo notes the unread contract once; a whole read of it silences the note', () => {
  const e = appSetup();
  assert.ok(note(run(e, edit(join(e.repo, 'expo/src/a.ts')))).includes(e.contract));
  assert.ok(!note(run(e, edit(join(e.repo, 'expo/src/b.ts')))).includes(e.contract));
  const fresh = appSetup();
  run(fresh, readDone(fresh.contract));
  assert.ok(!note(run(fresh, edit(join(fresh.repo, 'expo/src/a.ts')))).includes(fresh.contract));
  const outside = appSetup();
  assert.ok(!note(run(outside, edit(join(outside.other, 'x.md')))).includes(outside.contract));
});

test('only a checkout whose AGENTS.md imports the contract is an app repo; a link counts where it leads', () => {
  const e = appSetup();
  const has = (cwd) => startNote(e, cwd).includes(`also read ${e.contract}`);
  assert.ok(!has(dirname(e.contract)), 'the contract folder in Skills');
  assert.ok(!has(e.skillsRepo), 'the Skills root');
  assert.ok(!has(e.foundation), 'a repo that only names the contract in prose');
  assert.ok(has(join(e.repo, 'expo/src/not-created-yet')), 'a folder not created yet inside an app');
  mkdirSync(join(e.other, 'vendor/kit'), { recursive: true });
  writeFileSync(join(e.other, 'vendor/kit/AGENTS.md'), `${IMPORT}\n`);
  assert.ok(!has(join(e.other, 'vendor/kit')), 'a folder of another repo whose own AGENTS.md has the line');
  symlinkSync(e.other, join(e.repo, 'linked-other'));
  assert.ok(!has(join(e.repo, 'linked-other')), 'a link inside an app to another repo');
  symlinkSync(join(e.repo, 'expo/src'), join(e.other, 'linked-app-src'));
  assert.ok(has(join(e.other, 'linked-app-src')), 'a link elsewhere to a folder of an app');
  const outside = repoAt(mkdtempSync(join(tmpdir(), 'policy-outside-')), `${IMPORT}\n`);
  symlinkSync(outside, join(e.home, 'Projects/outside-app'));
  assert.ok(!has(join(e.home, 'Projects/outside-app')), 'a link below HOME to an app repo outside HOME');
  // The link out of an app goes first: the app note is once per agent, so a later wrong note would be swallowed.
  writeFileSync(join(e.other, 'plain.ts'), '');
  symlinkSync(join(e.other, 'plain.ts'), join(e.repo, 'expo/src/to-other.ts'));
  assert.ok(!note(run(e, edit(join(e.repo, 'expo/src/to-other.ts')))).includes(e.contract), 'an edited link in an app to another repo');
  writeFileSync(join(e.repo, 'expo/src/real.ts'), '');
  symlinkSync(join(e.repo, 'expo/src/real.ts'), join(e.other, 'to-app.ts'));
  assert.ok(note(run(e, edit(join(e.other, 'to-app.ts')))).includes(e.contract), 'an edited link to a file in an app');
});

test('an app lookup that fails keeps the start note and the other rules', () => {
  for (const broken of ['dir', 'unreadable']) {
    const e = appSetup();
    const agents = join(e.repo, 'AGENTS.md');
    if (broken === 'unreadable') chmodSync(agents, 0o000);
    else {
      rmSync(agents);
      mkdirSync(agents);
    }
    const start = startNote(e, join(e.repo, 'expo/src'));
    assert.match(start, /^Before any work, read/, broken);
    assert.ok(!start.includes(e.contract), broken);
    assert.match(note(run(e, edit(join(e.repo, 'AGENTS.md')))), /rule-change/, broken);
    if (broken === 'unreadable') chmodSync(agents, 0o644);
  }
});

test('a table whose app contract entry is unusable keeps the other rules', () => {
  const e = appSetup();
  const t = JSON.parse(readFileSync(table, 'utf8'));
  delete t.startDocs.appContract.file;
  e.table = join(e.home, 'triggers.json');
  writeFileSync(e.table, JSON.stringify(t));
  assert.equal(decision(run(e, bash('rm -f /tmp/x'))), 'deny');
  assert.match(startNote(e, e.repo), /^Before any work, read/);
  const gone = appSetup();
  rmSync(gone.contract);
  assert.ok(!startNote(gone, gone.repo).includes('fleet app repo'), 'no note for a missing contract file');
});

// A Claude subagent is one-shot: a SendMessage to a subagent id needs the subagent reference, and every call
// that passes carries the one-shot reminder.
const AGENT_ID = 'a77fdc3cd3aa7e249';
const ONE_SHOT = /^A Claude subagent is one-shot: no continuation to a completed subagent; a fix round or unfinished work goes to a new subagent with a complete brief, within the user's subagent approval, or to the main session \(role-main-session\/subagents-and-models › One-shot subagents\)\.$/m;
const send = (to) => ({ hook_event_name: 'PreToolUse', tool_name: 'SendMessage', tool_input: { to, message: 'fix round' } });
function subagentRef(e) {
  mkdirSync(join(e.policy, 'role-main-session/reference'), { recursive: true });
  const ref = join(e.policy, 'role-main-session/reference/subagents-and-models.md');
  writeFileSync(ref, '# x\n');
  return ref;
}

test('a message to a subagent id is refused once while the subagent reference is unread; later calls remind', () => {
  const e = setup();
  const ref = subagentRef(e);
  const first = run(e, send(AGENT_ID));
  assert.equal(decision(first), 'deny');
  const why = first.hookSpecificOutput.permissionDecisionReason;
  assert.ok(why.includes(ref));
  assert.ok(why.includes('a continuation to a completed subagent may not be sent at all'));
  assert.ok(!why.includes('retry the same call'));
  for (const to of [AGENT_ID, AGENT_ID, 'a0123456789abcdef']) {
    const later = run(e, send(to));
    assert.equal(decision(later), null, to);
    assert.match(note(later), ONE_SHOT, to);
  }
});

test('after a whole read of the subagent reference a message to a subagent passes, with the reminder every time', () => {
  const e = setup();
  run(e, readDone(subagentRef(e)));
  for (const to of [AGENT_ID, AGENT_ID, 'a0123456789abcdef']) {
    const o = run(e, send(to));
    assert.equal(decision(o), null, to);
    assert.match(note(o), ONE_SHOT, to);
  }
});

test('a message to a session or a named recipient is neither refused nor reminded', () => {
  const e = setup();
  subagentRef(e);
  for (const to of ['local_3f9a2c1d8e7b6a50', 'researcher', 'add', 'a77fdc3cd3aa7e24', 'A77FDC3CD3AA7E249']) {
    assert.equal(run(e, send(to)), null, to);
  }
});
