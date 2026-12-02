#!/usr/bin/env node
// Acceptance chain for an app job after its Codex review ended (follow-up: agent-config "Codex turn helper, wave waiter and
// acceptance chain", step 5): one background command turns a ACCEPT into a green narrow gate and a LOCAL commit of exactly
// the reviewed content; otherwise it changes nothing in git and says why in one line. No push, no follow-up edits, no deletion
// (only its own lock), no retry, no git restore/checkout/stash/reset/clean.
//
//   acceptance-chain.mjs --authority TEXT --fingerprint SHA --message MSG APP NAME ROUND LIST
//
// --authority  the main session's one-line statement of the job's commit authority and its source (required; printed back, never read as prose).
//          --authority and --message take at most 200 characters each.
// --fingerprint the delivery fingerprint (acceptance-fingerprint.sh, no --index) the main session computed when it dispatched the review; the review
//          directive of that turn (directives/NAME.prompt, or NAME.tROUND.prompt for ROUND >= 2) must hold the line `fingerprint: <SHA>`,
//          or, for a review that covers several repos, `fingerprint[APP]: <SHA>` (each repo its own line, at the start of the line;
//          a directive with both forms for APP stops at step 2).
// APP      a folder under the projects root with expo/ (foundation, skills, agent-config, follow-ups are refused).
// LIST    file with the job's repo-relative literal paths, one per line (a rename is its two ends; no symlink, no directory).
//
// Steps (each stops with one line): 1 validation, 2 review is ACCEPT and current, 3 repo state equals LIST, 4 content fingerprint,
// 5 narrow gate (narrow-gate.sh), 6 re-check of 3 and 4, 7 commit (commit-group.sh with COMMIT_FINGERPRINT and COMMIT_HEAD).
// Verdict is read from the log itself (not codex-last-message.js): the turn has a turn.completed event, NAME.exit is exactly 0 and
// the FIRST non-blank line of the last agent_message is ACCEPT, alone or followed by a dash or colon and more text such as
// "**ACCEPT — Tur 2.**" (leading #, * and blanks and trailing *, . and blanks stripped first).
//
// Output, exactly one stdout line:
//   ACCEPT CHAIN <COMMIT sha=<short> | STOPPED stage=<1..7>> APP NAME round=ROUND authority="<TEXT>" | <reason or commit subject>
// Exit: 0 committed; 1 invalid input, refused repo, earlier attempt reached step 7, fingerprint could not be computed (acceptance-fingerprint.sh
// exit other than 0 and 15, or not exactly one SHA-256 line); 9 busy (the lock exists: LOCK HELD <path> pid=<P>
// <live|dead|unreadable>); 10 review not ACCEPT or not current; 11 repo state differs; 12 fingerprint differs; 13 gate red;
// 14 commit step failed (commit-group code and stage in the line); 15 git read error (also commit-group exit 10, settled by readback:
// the line and the run record hold `commit: unknown` unless HEAD and the branch are proven unchanged); 16 gate did not run or left no evidence (also an
// unreadable gate output); 17 commit made but it differs from the reviewed delivery (sha in the line, commit left in place);
// 129/130/143 interrupted (the gate's or the commit helper's process group is sent TERM, polled until it is gone for 30 s, then
// KILL and up to 5 s more; only then the record is written and the chain exits).
// Step 7 (the commit window): the chain records the branch (HEAD's symbolic ref) and HEAD before it starts commit-group.sh in its
// own process group. Only two results are taken as received: exit 0 whose last stdout line is `sha=<full>` (verified, 0; <full>
// is exactly the length of the recorded HEAD, so 40 or 64 hex digits; a malformed ID is not a result) and
// exit 9 with a sha line (verified mismatch, 17). Every other result (exit 10 included, whatever its text), a signal, a spawn
// error, a garbled or oversized output, an exception, or an interrupt of the chain inside the window is settled by readback: the
// helper's group is stopped first (as the gate's), then the failed-commit result (14; 15 for exit 10; or the chain's own
// 129/130/143 when it was interrupted) stands only if HEAD is still a symbolic ref to the recorded branch and that branch and
// HEAD still point to the recorded SHA; in every other case the result is `commit: unknown` (15, or the chain's own signal code)
// with the observed HEAD SHA when it advanced, else the SHA the helper reported. An advanced HEAD is never reported as success
// by readback; nothing is rolled back (ref and stage stay as they are). Arbitration: every Git read of the window (readback,
// stage count, the verified commit's own subject) happens before the result is chosen; then one event-loop poll phase lets a
// signal that already reached the chain take over (its own code with readback); after that the record and the line are written
// without any further read, and a later signal is after the window.
// Gate evidence: green only when the gate exits 0 AND the last non-empty line of its output is exactly `narrow gate rc=0`.
// One run per NAME, ROUND and APP at a time, so one review that spans several repos commits each repo through its own run: lock
// in-flight/locks/accept-chain/APP/NAME-tROUND holds only `pid`; the chain's own trap removes it. An existing lock is never removed or
// taken over by anyone but its owner: a lock left by a killed chain is reported (LOCK HELD <path> pid=<P>, exit 9) and stays; the
// main session reports it, it does not delete it. The run record logs/accept-chain/APP/NAME-tROUND.json lists attempts (each with its
// own gate folder logs/accept-chain/APP/NAME-tROUND-<n>/); a new run is refused when an earlier attempt reached step 7 or when the
// record exists but cannot be read (any error other than "does not exist").
// Earlier format (keyed by NAME and ROUND alone, no repo): its lock locks/accept-NAME-tROUND refuses every run of that NAME and ROUND
// (exit 9), and its record logs/accept-NAME-tROUND.json is read fail-closed: unreadable, or an attempt that reached step 7,
// refuses the run in every repo, because that record does not say its repo. Neither is written or removed here.
// A failed record write at the end is reported on stderr; the exit code stays.
// After a crash the main session reads the record and the real refs; nothing is recovered here.
// Paths follow the same rules as acceptance-fingerprint.sh (no absolute path, no `..` anywhere, no empty or `.` segment, no `.git`, no
// trailing `/`, no leading `:`, no control character U+0000-U+001F or U+007F).
// Test-only overrides: ACCEPT_NARROW_GATE (gate command), RELEASE_PROJECTS_DIR (projects root), HOME (logs), ACCEPT_TEST_PAUSE=6 with
// ACCEPT_TEST_SIGNAL=<dir> (after step 6 write <dir>/paused and wait for <dir>/continue), ACCEPT_TEST_TERM_MS (the 30 s TERM wait).
import { parseArgs } from 'node:util';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'];
for (const v of GIT_VARS) delete process.env[v];
const baseEnv = { ...process.env };
const gitEnv = { ...baseEnv, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0' };

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME ?? os.homedir();
const PROJ = process.env.RELEASE_PROJECTS_DIR ?? path.join(HOME, 'Projects');
const INFLIGHT = path.join(HOME, 'Projects/follow-ups/in-flight');
const LOGS = path.join(INFLIGHT, 'logs');
const REFUSED = ['foundation', 'skills', 'agent-config', 'follow-ups'];
// Control characters, including the Unicode line and paragraph separators.
const CNTRL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
// Path rule shared with acceptance-fingerprint.sh: U+0000-U+001F and U+007F only.
// eslint-disable-next-line no-control-regex
const PATH_CNTRL = /[\u0000-\u001f\u007f]/;

const ctx = { app: '?', name: '?', round: '?', authority: '', stepNumber: 1 };
const S = (v) => String(v ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '?').slice(0, 300);

let lockPath = null;
let record = null;
let recPath = null;
let att = null;
let gatePgid = null;
let interrupted = null;
// Process groups this run started and could not confirm gone (stopSubject): each is reported on the result line after the
// capped reason and in the run record (live_groups), on every completion path, however long the reason is.
const liveGroups = [];
// The commit window (step 7): { repo, branch, head } from just before commit-group.sh starts until the chain exits; helperPgid is
// the helper's process group (spawned detached, so its PID is the group id).
let window7 = null;
let helperPgid = null;
// The made commit's subject read (step 7, before the arbitration point) runs in its own process group: subjectPgid.
let subjectPgid = null;
const SUBJECT_MS = 10000;
// A full object ID: exactly 40 or 64 hex digits, never Git's null object ID (all zeros), which names no commit. The gate-start
// HEAD must be such an ID (checked before it is stored); from then on exactly its length (the repository's hash).
let OIDHEX = '(?:[0-9a-f]{40}|[0-9a-f]{64})';
const HELPER_MAX = 64 * 1024 * 1024;
// Test seam: a shorter TERM wait, honoured only as a decimal integer 1..30000; anything else keeps the 30000 ms default.
const TERM_RAW = process.env.ACCEPT_TEST_TERM_MS ?? '';
const TERM_MS = /^[0-9]{1,5}$/.test(TERM_RAW) && Number(TERM_RAW) >= 1 && Number(TERM_RAW) <= 30000 ? Number(TERM_RAW) : 30000;

class GitErr extends Error {
  constructor(args) {
    super(`Git read failed: git ${args[0]}`);
    this.args = args;
  }
}

function saveRecord() {
  if (!record) return;
  const tmp = `${recPath}.tmp${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
  fs.renameSync(tmp, recPath);
}

function step(n) {
  ctx.stepNumber = n;
  if (att) {
    att.last_stage = n;
    saveRecord();
  }
}

function releaseLock() {
  if (!lockPath) return;
  try {
    fs.rmSync(path.join(lockPath, 'pid'), { force: true });
    fs.rmdirSync(lockPath);
  } catch {
    // The lock is this run's own; a failure here leaves it for the main session to read.
  }
  lockPath = null;
}

function finish(code, reason, { commit = null, stepNumber = ctx.stepNumber } = {}) {
  const live = liveGroups.length ? ` [${liveGroups.join('; ')}]` : '';
  if (att) {
    att.state = commit ? 'commit done' : att.state === 'commit started' ? `commit started; result: ${S(reason)}` : `stopped: ${S(reason)}`;
    att.state += live;
    if (liveGroups.length) att.live_groups = [...liveGroups];
    att.exit = code;
    try {
      saveRecord();
    } catch (e) {
      // The line below is still printed and the exit code stays; the record is best effort at this point.
      try {
        fs.writeSync(2, `acceptance-chain: could not write run record (${S(e?.code ?? e?.message)}): ${S(recPath)}\n`);
      } catch {
        // stderr is gone too
      }
    }
  }
  releaseLock();
  const head = commit ? `COMMIT sha=${commit}` : `STOPPED stage=${stepNumber}`;
  const text = `ACCEPT CHAIN ${head} ${S(ctx.app)} ${S(ctx.name)} round=${S(ctx.round)} authority="${S(ctx.authority)}" | ${S(reason)}${live}\n`;
  try {
    fs.writeSync(1, text);
  } catch {
    // stdout is gone: the record (when written) still holds the result and the exit code stays
  }
  process.exit(code);
}

process.on('exit', releaseLock);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// TERM to a whole process group (the gate's or the commit helper's), wait until it is gone (not just its leader); after the
// deadline KILL and wait up to 5 s more. Returns { gone, killed } (killed: KILL was needed, so the group's own traps did not run).
async function stopGroup(pgid) {
  if (!(Number.isInteger(pgid) && pgid > 1) || !groupAlive(pgid)) return { gone: true, killed: false };
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {
    // already gone
  }
  for (let t = Date.now(); groupAlive(pgid) && Date.now() - t < TERM_MS; ) await sleep(50);
  if (!groupAlive(pgid)) return { gone: true, killed: false };
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {
    // already gone
  }
  for (let t = Date.now(); groupAlive(pgid) && Date.now() - t < 5000; ) await sleep(50);
  return { gone: !groupAlive(pgid), killed: true };
}

for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(sig, async () => {
    if (interrupted) return; // already stopping the group
    interrupted = { sig, code };
    if (window7) {
      // Inside the commit window: stop the helper's group, then read back and exit with this signal's code.
      await settleCommit({ exit: code, why: `interrupted (${sig})` });
      return;
    }
    const stop = await stopGroup(gatePgid);
    const where = att?.gate_dir ? `; gate output: ${att.gate_dir}` : '';
    finish(code, `interrupted (${sig})${stop.gone ? '' : `; gate process group is still running pgid=${gatePgid}`}${where}`);
  });
}

// Readback after the helper's group is gone (decision: only Git state can take a result out of `commit: unknown`).
// same: HEAD is a symbolic ref to the recorded branch, and that branch and HEAD both resolve to the recorded SHA.
// now: the observed HEAD SHA, or null when it cannot be read. Every git call has a timeout; any failure means "not proven".
function readback({ repo, branch, head }) {
  const o = { env: gitEnv, encoding: 'utf8', timeout: 10000 };
  const sha = (args) => {
    const r = spawnSync('git', ['-C', repo, ...args], o);
    return !r.error && r.status === 0 && new RegExp(`^${OIDHEX}\\n$`).test(r.stdout) ? r.stdout.trim() : null;
  };
  const now = sha(['rev-parse', '--verify', '-q', 'HEAD']);
  if (branch === null || now === null) return { same: false, now };
  const sr = spawnSync('git', ['-C', repo, 'symbolic-ref', '-q', 'HEAD'], o);
  if (sr.error || sr.status !== 0 || sr.stdout !== `${branch}\n`) return { same: false, now };
  return { same: now === head && sha(['rev-parse', '--verify', '-q', branch]) === head, now };
}

function stageState(repo) {
  try {
    const n = git(repo, ['diff', '--cached', '--name-only', '--no-renames', '-z']).split('\0').filter(Boolean).length;
    return n === 0 ? 'empty' : `${n} files`;
  } catch {
    return 'unreadable';
  }
}

// The made commit's subject (`git log -1 --format=%s <sha>`; a commit-msg hook may have rewritten the requested message), read
// before the arbitration point. The read is asynchronous, so a signal that reaches the chain meanwhile runs its handler at once
// (whose settle kills the read first), and it is bounded on its own: it runs in its own process group, which is killed with
// SIGKILL after SUBJECT_MS (a read holds no lock), whatever the child does with TERM or with its output pipe. Resolves with the
// subject, or null when it cannot be read; the caller then ends the whole group with stopSubject (a member may outlive the
// leader), so the chain never exits while the read's group is alive and unreported.
function readSubject(repo, sha) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timer = null;
    const end = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child;
    try {
      child = spawn('git', ['-C', repo, 'log', '-1', '--format=%s', sha], { env: gitEnv, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      end(null);
      return;
    }
    subjectPgid = child.pid ?? null;
    timer = setTimeout(() => {
      killSubject();
      end(null);
    }, SUBJECT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.on('error', () => end(null));
    // The leader's close settles the value only; the group stays owned (subjectPgid) until stopSubject has seen it gone.
    child.on('close', (code, signal) => {
      end(code === 0 && signal === null && out.endsWith('\n') ? out.slice(0, -1) : null);
    });
  });
}

function killSubject() {
  if (!(Number.isInteger(subjectPgid) && subjectPgid > 1)) return;
  try {
    process.kill(-subjectPgid, 'SIGKILL');
  } catch {
    // already gone
  }
}

// Ends the subject read's group, whatever its leader did (a member may outlive a leader that closed normally): SIGKILL to the
// whole group when any member is alive, then a wait of up to 5 s for it to be gone. Ownership (subjectPgid) is released only
// once the group is seen gone. Returns true when it is gone (or there was none); when it is still alive, its identity goes to
// liveGroups, which finish() reports on every path.
async function stopSubject() {
  const pgid = subjectPgid;
  if (!(Number.isInteger(pgid) && pgid > 1)) return true;
  if (groupAlive(pgid)) {
    killSubject();
    for (let t = Date.now(); groupAlive(pgid) && Date.now() - t < 5000; ) await sleep(50);
  }
  const note = `subject reader process group is still running pgid=${pgid}`;
  if (groupAlive(pgid)) {
    if (!liveGroups.includes(note)) liveGroups.push(note);
    return false;
  }
  // The latest observation wins: a note an earlier (or concurrent) call left when its own wait ran out goes once the group is
  // seen gone, so the line and the record report only a group that was still alive at the last look.
  const i = liveGroups.indexOf(note);
  if (i !== -1) liveGroups.splice(i, 1);
  if (subjectPgid === pgid) subjectPgid = null;
  return true;
}

// The arbitration point of the commit window. Before a result is recorded (the record write and the line that follow are
// synchronous and read nothing), the event loop is given one full poll phase (a timer, then an immediate: whatever phase the
// caller runs in, the poll phase that dispatches pending signals lies between the two), so a signal that already reached the
// chain runs its handler; if one did, the handler's settle owns the outcome (the chain's own 129/130/143 with readback) and this
// path waits. A signal that arrives after this point is after the window: the record being written is the result.
async function arbitrate() {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setImmediate(r));
  if (interrupted) await new Promise(() => {});
}

// Settles a commit window whose result is not taken as received (helper result r, including every exit 10, or an interrupt /
// exception of the chain): stop the helper's group, read back, record, exit. exit: the chain's own signal code when
// interrupted, else null. With no write proven (HEAD and branch unchanged): exit 10 stays 15 (a git read error, no commit),
// every other helper result is 14; the stage state is reported. Otherwise `commit: unknown` (15 or the signal code) with the
// observed HEAD when it advanced, else the SHA the helper reported, else the observed HEAD.
async function settleCommit({ exit = null, why = '', r = null }) {
  const w = window7;
  await stopSubject();
  const stop = await stopGroup(helperPgid);
  // A second signal or a concurrent settle only waits: the first settle owns the outcome.
  if (exit === null && interrupted) await new Promise(() => {});
  const rb = readback(w);
  const hl = r ? helperLines(r) : { lines: [], last: '', sha: null };
  const ten = r !== null && !r.error && !r.signal && r.code === 10;
  const stage = rb.same && stop.gone ? stageState(w.repo) : null;
  if (exit === null) await arbitrate();
  if (rb.now !== null) att.head_after = rb.now;
  const helper = `commit-group=${r ? r.code ?? (r.signal ? `signal ${r.signal}` : `error ${r.error ?? '?'}`) : '?'}`;
  const alive = stop.gone ? '' : ` (commit helper process group is still running pgid=${helperPgid})`;
  const killed = stop.killed ? ' (commit helper was killed. The Git lock may remain)' : '';
  // Exit 10's structured line (`UNVERIFIED sha=<full> <step>`) and its underlying message are kept as display.
  const unv = ten ? hl.lines.find((l) => l.startsWith('UNVERIFIED')) : undefined;
  const under = ten ? (hl.lines.filter((l) => !l.startsWith('sha=') && !l.startsWith('UNVERIFIED')).pop() ?? '') : hl.last;
  const shown = `${unv ? `; ${unv}` : ''}${under ? `; ${under}` : ''}`;
  if (stage !== null) {
    if (exit !== null) finish(exit, `${why}; no commit (HEAD and branch unchanged) stage=${stage}${killed}`, { stepNumber: 7 });
    if (ten) finish(15, `${helper} no commit (HEAD and branch unchanged) stage=${stage}${killed}${shown}`, { stepNumber: 7 });
    const why14 = why ? ` (${why})` : r?.code === 0 ? ' (missing SHA line)' : '';
    finish(14, `${helper} stage=${stage}${why14}${killed}; ${hl.last}`, { stepNumber: 7 });
  }
  att.commit = 'unknown';
  const known = rb.now !== null && rb.now !== w.head ? rb.now : (hl.sha ?? rb.now);
  if (known) att.commit_sha = known;
  const tail = `commit: unknown sha=${known ?? '?'}${alive}${killed}`;
  if (exit !== null) finish(exit, `${why}; ${tail}`, { stepNumber: 7 });
  finish(15, `${helper} ${tail}${why ? `; ${why}` : ''}${shown}`, { stepNumber: 7 });
}

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new GitErr(args);
  return r.stdout;
}

function badPath(p) {
  if (PATH_CNTRL.test(p)) return 'control character in a path';
  if (p.startsWith('/') || p.startsWith(':')) return `path must be repo-relative (no leading / or :): ${p}`;
  if (p.includes('..')) return `path contains "..": ${p}`;
  if (p.endsWith('/')) return `path is a directory: ${p}`;
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.' || seg === '.git') return `forbidden path segment in: ${p}`;
  }
  return null;
}

function list(set, n = 5) {
  const a = [...set].sort();
  return a.length === 0 ? '-' : a.slice(0, n).join(', ') + (a.length > n ? ` (+${a.length - n} more, total ${a.length})` : '');
}

function parseInput() {
  let parsed;
  try {
    parsed = parseArgs({ options: { authority: { type: 'string' }, fingerprint: { type: 'string' }, message: { type: 'string' } }, allowPositionals: true, strict: true });
  } catch (e) {
    finish(1, `invalid argument: ${e.message}`);
  }
  const { values: v, positionals: pos } = parsed;
  [ctx.app = '?', ctx.name = '?', ctx.round = '?'] = pos;
  ctx.authority = v.authority ?? '';
  if (REFUSED.includes(ctx.app)) finish(1, `unsupported repo: ${ctx.app}`);
  if (pos.length !== 4) finish(1, `expected four positional arguments: APP NAME ROUND LIST (got ${pos.length})`);
  const [app, name, round, pathListFile] = pos;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(app)) finish(1, 'invalid APP name');
  if (!/^[1-9][0-9]{0,8}$/.test(round)) finish(1, 'ROUND must be a 1–9 digit integer starting with 1–9');
  if (!/^[A-Za-z0-9._-]+$/.test(name) || /\.t[0-9]+$/.test(name)) finish(1, 'NAME allows letters, digits, dots, underscores and hyphens and cannot end in .t<number>');
  for (const [k, val] of [['--authority', v.authority], ['--message', v.message]]) {
    if (typeof val !== 'string' || val.trim() === '') finish(1, `${k} is required and cannot be blank`);
    if (CNTRL.test(val)) finish(1, `${k} must be one line without control characters`);
    if (val.length > 200) finish(1, `${k} must be at most 200 characters`);
  }
  if (typeof v.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(v.fingerprint)) finish(1, '--fingerprint must be a 64-digit SHA-256');
  let raw;
  try {
    raw = fs.readFileSync(pathListFile, 'utf8');
  } catch {
    finish(1, 'could not read LIST');
  }
  const paths = new Set();
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const bad = badPath(line);
    if (bad) finish(1, bad);
    paths.add(line);
  }
  if (paths.size === 0) finish(1, 'LIST is empty');
  return { app, name, round, fingerprint: v.fingerprint, message: v.message, paths: [...paths].sort() };
}

function checkRepo(app, paths) {
  const link = path.join(PROJ, app);
  let st;
  try {
    st = fs.lstatSync(link);
  } catch {
    finish(1, `repo not found: ${link}`);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) finish(1, `APP must be a real directory: ${link}`);
  const real = fs.realpathSync(link);
  const top = spawnSync('git', ['-C', link, 'rev-parse', '--show-toplevel'], { env: gitEnv, encoding: 'utf8' });
  if (top.status !== 0 || fs.realpathSync(top.stdout.trim()) !== real) finish(1, 'APP directory is not the Git root');
  let expoDir = false;
  try {
    expoDir = fs.statSync(path.join(real, 'expo')).isDirectory();
  } catch {
    // absent
  }
  if (!expoDir) finish(1, 'expo/ directory is missing');
  if (!process.env.ACCEPT_NARROW_GATE) {
    let gateReal = null;
    try {
      gateReal = fs.realpathSync(path.join(HOME, 'Projects', app));
    } catch {
      // handled below
    }
    if (gateReal !== real) finish(1, 'narrow-gate.sh runs under $HOME/Projects/APP, but RELEASE_PROJECTS_DIR points to another tree');
  }
  const fm = spawnSync('git', ['-C', real, 'config', '--type=bool', '--default', 'true', '--get', 'core.filemode'], { env: gitEnv, encoding: 'utf8' });
  if (fm.status !== 0 || fm.stdout.trim() !== 'true') finish(1, 'core.filemode must be true');
  for (const p of paths) {
    const segs = p.split('/');
    let cur = real;
    for (let i = 0; i < segs.length - 1; i++) {
      cur = path.join(cur, segs[i]);
      let s;
      try {
        s = fs.lstatSync(cur);
      } catch {
        break;
      }
      if (s.isSymbolicLink()) finish(1, `path has a symlink ancestor (commit manually): ${p}`);
    }
    let s;
    try {
      s = fs.lstatSync(path.join(real, p));
    } catch {
      continue; // absent: a deletion
    }
    if (!s.isFile()) finish(1, `LIST path is not a regular file (commit manually): ${p}`);
  }
  return real;
}

// One run is keyed by NAME, ROUND and the repo, so one review that spans several repos commits each repo through its own run.
// Its lock, record and gate folders sit under `accept-chain/<APP>/` as `<NAME>-t<ROUND>` (+ `.json`, + `-<attempt>`): APP has no
// slash and ROUND is digits only, so every NAME, ROUND and APP has its own paths, and none is a path of the earlier format, whose
// lock and record sit directly in locks/ and logs/ as `accept-<NAME>-t<ROUND>` (letter case is folded on this filesystem, as for
// the directives and round archives a NAME already names).
const runPath = (dir, name, round, app, suffix = '') => path.join(dir, 'accept-chain', app, `${name}-t${round}${suffix}`);
// The key before the repo joined it: a lock or record under it comes from a chain of the earlier format.
const legacyKey = (name, round) => `${name}-t${round}`;

function lockHeld(p) {
  // Information only (kill -0): the lock is never removed or taken over; the main session decides.
  let pid = '?';
  let state = 'unreadable';
  try {
    const rpid = fs.readFileSync(path.join(p, 'pid'), 'utf8').trim();
    if (/^[0-9]+$/.test(rpid) && Number(rpid) > 0) {
      pid = rpid;
      try {
        process.kill(Number(rpid), 0);
        state = 'live';
      } catch (err) {
        state = err.code === 'ESRCH' ? 'dead' : err.code === 'EPERM' ? 'live' : 'unreadable';
      }
    }
  } catch {
    // no readable pid record
  }
  finish(9, `LOCK HELD ${p} pid=${pid} ${state}`);
}

function acquireLock(name, round, app) {
  const locks = path.join(INFLIGHT, 'locks');
  fs.mkdirSync(locks, { recursive: true });
  // A chain of the earlier format holds NAME+ROUND for whichever repo it runs in: no run of this NAME and ROUND starts beside it.
  const legacy = path.join(locks, `accept-${legacyKey(name, round)}`);
  if (fs.existsSync(legacy)) lockHeld(legacy);
  const p = runPath(locks, name, round, app);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(p);
  } catch (e) {
    if (e.code !== 'EEXIST') finish(1, `could not acquire lock: ${e.code}`);
    lockHeld(p);
  }
  lockPath = p;
  fs.writeFileSync(path.join(p, 'pid'), `${process.pid}\n`);
}

// A record of the earlier format (keyed by NAME and ROUND alone) does not say its repo. Read fail-closed: unreadable refuses,
// and an attempt that reached the commit step refuses this NAME and ROUND in every repo, as that format did.
function checkLegacyRecord(name, round) {
  const legacy = path.join(LOGS, `accept-${legacyKey(name, round)}.json`);
  let old;
  try {
    fs.lstatSync(legacy);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    finish(1, `could not read run record (${e.code ?? 'stat'}): ${legacy}`);
  }
  try {
    old = JSON.parse(fs.readFileSync(legacy, 'utf8'));
    if (!Array.isArray(old.attempts)) throw new Error('missing attempts');
  } catch {
    finish(1, `could not read run record: ${legacy}`);
  }
  if (old.attempts.some((a) => (a.last_stage ?? 0) >= 7))
    finish(1, `a previous attempt started the commit step: ${legacy} (earlier format: its repo is not recorded); main session must check the record and Git refs (${old.attempts.length} attempts)`);
}

function openRecord(name, round, app) {
  recPath = runPath(LOGS, name, round, app, '.json');
  fs.mkdirSync(path.dirname(recPath), { recursive: true });
  checkLegacyRecord(name, round);
  record = { name: name, round: Number(round), app: app, attempts: [] };
  // Only "does not exist" means no earlier attempt; any other error reading the path refuses the run (fail closed).
  let exists = true;
  try {
    fs.lstatSync(recPath);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      record = null;
      finish(1, `could not read run record (${e.code ?? 'stat'}): ${recPath}`);
    }
    exists = false;
  }
  if (exists) {
    try {
      record = JSON.parse(fs.readFileSync(recPath, 'utf8'));
      if (!Array.isArray(record.attempts)) throw new Error('missing attempts');
    } catch {
      record = null;
      finish(1, `could not read run record: ${recPath}`);
    }
    if (record.attempts.some((a) => (a.last_stage ?? 0) >= 7)) {
      const n = record.attempts.length;
      record = null;
      finish(1, `a previous attempt started the commit step: ${recPath}; main session must check the record and Git refs (${n} attempts)`);
    }
  }
  att = { no: record.attempts.length + 1, start: new Date().toISOString(), last_stage: 1, state: 'started', gate_dir: null, head_before: null, branch: null, head_after: null, commit: null, commit_sha: null, commit_code: null, exit: null, term_ms: TERM_MS };
  record.attempts.push(att);
  saveRecord();
}

function turnProblem(name, round) {
  if (fs.existsSync(path.join(LOGS, `${name}.t${round}.jsonl`))) return `round is archived (${name}.t${round}.jsonl exists)`;
  if (round >= 2 && !fs.existsSync(path.join(LOGS, `${name}.t${round - 1}.jsonl`))) return `round ${round} has not started or the previous round archive is missing (${name}.t${round - 1}.jsonl)`;
  return null;
}

function checkReview(app, name, round, fingerprint, stepNumber) {
  const stop = (why) => finish(10, why, { stepNumber });
  let p = turnProblem(name, Number(round));
  if (p) stop(p);
  const dfile = path.join(INFLIGHT, 'directives', Number(round) === 1 ? `${name}.prompt` : `${name}.t${round}.prompt`);
  let dtext;
  try {
    dtext = fs.readFileSync(dfile, 'utf8');
  } catch {
    stop(`could not read review directive: ${path.basename(dfile)}`);
  }
  // A review that covers several repos names each repo's fingerprint on its own line as `fingerprint[<repo>]: <SHA>`;
  // this app's line is the one checked and the other repos' lines are not read. Like the plain form, a field starts at
  // the beginning of its line (an indented line is not a field). A directive holds either tagged lines for APP or plain ones.
  const lines = dtext.split('\n').map((l) => l.replace(/\r$/, ''));
  const base = path.basename(dfile);
  const tagLabel = `fingerprint[${app}]:`;
  const tagged = lines.filter((l) => l.startsWith(tagLabel));
  const plain = lines.filter((l) => l.startsWith('fingerprint:'));
  if (tagged.length && plain.length) stop(`review directive has both "fingerprint:" and "${tagLabel}" lines (${base})`);
  if (!tagged.length && !plain.length) stop(`review directive has no "fingerprint: <SHA>" or "${tagLabel} <SHA>" line (${base})`);
  const label = tagged.length ? tagLabel : 'fingerprint:';
  const plines = tagged.length ? tagged : plain;
  if (!plines.includes(`${label} ${fingerprint}`)) stop(`review directive has a different "${label} <SHA>" line (${base})`);
  if (plines.some((l) => l !== `${label} ${fingerprint}`)) stop(`review directive has conflicting ${label} lines (${base})`);
  if (!fs.existsSync(path.join(LOGS, `done-${name}`))) stop(`done-${name} is missing (round has not finished)`);
  let exit;
  try {
    exit = fs.readFileSync(path.join(LOGS, `${name}.exit`), 'utf8');
  } catch {
    stop(`${name}.exit is missing`);
  }
  if (exit.replace(/\n$/, '') !== '0') stop(`${name}.exit is nonzero: ${S(exit.trim()).slice(0, 20)}`);
  let log;
  try {
    log = fs.readFileSync(path.join(LOGS, `${name}.jsonl`), 'utf8');
  } catch {
    stop(`${name}.jsonl could not be read`);
  }
  let completed = false;
  let last = null;
  for (const line of log.split('\n')) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === 'turn.completed') completed = true;
    if (ev?.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') last = ev.item.text;
  }
  p = turnProblem(name, Number(round));
  if (p) stop(p);
  if (!completed) stop('log has no turn.completed event');
  if (last === null) stop('log has no agent_message event');
  const first = last.split(/\r?\n/).find((l) => l.trim() !== '') ?? '';
  const verdict = first.replace(/^[#*\s]+/, '').replace(/[*.\s]+$/, '');
  if (!/^ACCEPT(?:\s*[—–:-].*)?$/.test(verdict)) stop(`verdict=${S(verdict).slice(0, 40)} (expected ACCEPT)`);
}

function uncommitted(repo) {
  const out = git(repo, ['status', '--porcelain', '-z', '--no-renames', '-uall']);
  const set = new Set();
  for (const e of out.split('\0')) {
    if (e === '') continue;
    const code = e.slice(0, 2);
    const p = e.slice(3);
    if (code === '??' && path.basename(p) === 'node_modules') {
      try {
        if (fs.lstatSync(path.join(repo, p)).isSymbolicLink()) continue;
      } catch {
        // not there: keep it listed
      }
    }
    set.add(p);
  }
  return set;
}

function checkState(repo, paths, stepNumber) {
  const staged = git(repo, ['diff', '--cached', '--name-only', '--no-renames', '-z']).split('\0').filter(Boolean);
  if (staged.length > 0) finish(11, `index is not empty: ${list(new Set(staged))}`, { stepNumber });
  const have = uncommitted(repo);
  const want = new Set(paths);
  const extra = new Set([...have].filter((x) => !want.has(x)));
  const missing = new Set([...want].filter((x) => !have.has(x)));
  if (extra.size > 0 || missing.size > 0) finish(11, `repo changes differ from LIST. Extra: ${list(extra)}; missing: ${list(missing)}`, { stepNumber });
}

function checkFingerprint(repo, paths, fingerprint, stepNumber) {
  const r = spawnSync(path.join(SCRIPT_DIR, 'acceptance-fingerprint.sh'), [repo, '/dev/stdin'], { env: gitEnv, input: paths.join('\n') + '\n', encoding: 'utf8' });
  if (r.status === 15) throw new GitErr(['acceptance-fingerprint.sh']);
  // Anything but exit 0 with exactly one SHA-256 line is a fingerprint that could not be computed (exit 1), never a difference (12).
  const last = S(String(r.stderr ?? '').trim().split('\n').pop());
  const why = [r.status !== null ? `exit ${r.status}` : '', r.signal ? `signal ${r.signal}` : '', r.error ? (r.error.code ?? 'spawn') : ''].filter(Boolean).join(', ');
  if (r.error || r.status !== 0) finish(1, `could not compute fingerprint (${why}): ${last}`, { stepNumber });
  const out = String(r.stdout ?? '');
  if (!/^[0-9a-f]{64}\n$/.test(out)) finish(1, `could not compute fingerprint (invalid output): ${last}`, { stepNumber });
  const got = out.trim();
  if (got !== fingerprint) finish(12, `content fingerprint differs: expected ${fingerprint.slice(0, 12)}…, got ${got.slice(0, 12)}…`, { stepNumber });
}

function runGate(app, gateDir) {
  const cmd = process.env.ACCEPT_NARROW_GATE ?? path.join(SCRIPT_DIR, 'narrow-gate.sh');
  const fd = fs.openSync(path.join(gateDir, 'gate.out'), 'w');
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, [app], { detached: true, stdio: ['ignore', fd, fd], env: { ...baseEnv, GATE_TMP: gateDir }, cwd: gateDir });
    } catch (e) {
      fs.closeSync(fd);
      resolve({ code: null, signal: null, error: e.code ?? 'spawn' });
      return;
    }
    gatePgid = child.pid;
    child.on('error', (e) => resolve({ code: null, signal: null, error: e.code ?? 'spawn' }));
    child.on('close', (code, signal) => {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
      resolve({ code, signal });
    });
  });
}

async function duraklat(n) {
  if (process.env.ACCEPT_TEST_PAUSE !== String(n) || !process.env.ACCEPT_TEST_SIGNAL) return;
  const dir = process.env.ACCEPT_TEST_SIGNAL;
  fs.writeFileSync(path.join(dir, 'paused'), '');
  for (let i = 0; i < 1200 && !fs.existsSync(path.join(dir, 'continue')); i++) await new Promise((r) => setTimeout(r, 50));
}

async function main() {
  const inp = parseInput();
  const { app, name, round, fingerprint, message, paths } = inp;
  const repo = checkRepo(app, paths);
  acquireLock(name, round, app);
  openRecord(name, round, app);

  step(2);
  checkReview(app, name, round, fingerprint, 2);

  step(3);
  checkState(repo, paths, 3);

  step(4);
  checkFingerprint(repo, paths, fingerprint, 4);

  step(5);
  const gateDir = runPath(LOGS, name, round, app, `-${att.no}`);
  try {
    fs.mkdirSync(gateDir);
  } catch (e) {
    finish(1, `could not open gate directory (${e.code}): ${gateDir}`, { stepNumber: 5 });
  }
  att.gate_dir = gateDir;
  const headBefore = git(repo, ['rev-parse', 'HEAD']).trim();
  // The baseline must be a concrete object ID: right length and not Git's null ID (all zeros), checked before it is stored.
  if (!new RegExp(`^${OIDHEX}$`).test(headBefore) || /^0+$/.test(headBefore)) throw new GitErr(['rev-parse', 'HEAD']);
  OIDHEX = `(?!0{${headBefore.length}})[0-9a-f]{${headBefore.length}}`;
  att.head_before = headBefore;
  saveRecord();
  const g = await runGate(app, gateDir);
  // The signal handler stops the whole gate group and then ends the chain; the leader's exit alone never does.
  if (interrupted) await new Promise(() => {});
  let gateOut = '';
  try {
    gateOut = fs.readFileSync(path.join(gateDir, 'gate.out'), 'utf8');
  } catch (e) {
    // An unreadable gate output is no evidence (16), never a red gate.
    finish(16, `could not read gate output (${e.code ?? 'read error'}); output: ${gateDir}`, { stepNumber: 5 });
  }
  const gateLines = gateOut.split('\n').map((l) => l.replace(/\r$/, ''));
  const rcLines = gateLines.filter((l) => /\brc=[0-9]+\s*$/.test(l));
  const lastNonEmpty = gateLines.filter((l) => l.trim() !== '').pop() ?? '';
  if (g.code === 0) {
    if (lastNonEmpty !== 'narrow gate rc=0') finish(16, `missing gate evidence (exit 0 without a final "narrow gate rc=0" line); output: ${gateDir}`, { stepNumber: 5 });
  } else if (g.code === 1) {
    const queue = rcLines.find((l) => [69, 75, 76].includes(Number(/\brc=([0-9]+)\s*$/.exec(l)[1])));
    if (queue) finish(16, `gate did not run (queue): ${queue.trim()} (output: ${gateDir})`, { stepNumber: 5 });
    const first = rcLines.find((l) => !/\brc=0\s*$/.test(l));
    finish(13, `gate failed: ${first ? first.trim() : 'missing rc line'} (output: ${gateDir})`, { stepNumber: 5 });
  } else {
    finish(16, `gate did not run (exit=${g.code ?? g.signal ?? g.error}); output: ${gateDir}`, { stepNumber: 5 });
  }

  step(6);
  const p6 = turnProblem(name, Number(round));
  if (p6) finish(10, p6, { stepNumber: 2 });
  checkState(repo, paths, 6);
  checkFingerprint(repo, paths, fingerprint, 6);
  if (git(repo, ['rev-parse', 'HEAD']).trim() !== headBefore) finish(11, 'HEAD changed during the gate', { stepNumber: 6 });
  await duraklat(6);

  // The branch and HEAD are recorded before the window opens (a read failure here is 15 before any write).
  // The retry fence (step 7) and the readback baseline are published in one record write, before the helper is spawned.
  const branch = currentBranch(repo);
  att.state = 'commit started';
  att.expected_parent = headBefore;
  att.branch = branch;
  step(7);
  window7 = { repo, branch, head: headBefore };
  const r = await runHelper([app, message, ...paths], { ...baseEnv, COMMIT_FINGERPRINT: fingerprint, COMMIT_HEAD: headBefore });
  // An interrupt of the chain during the helper's run is settled by the signal handler.
  if (interrupted) await new Promise(() => {});
  const { lines: outLines, last: lastLine } = helperLines(r);
  const shaRe = new RegExp(`^sha=${OIDHEX}$`);
  const shaLine = outLines.find((l) => shaRe.test(l));
  const code = r.code;
  att.commit_code = code ?? (r.signal ? `signal ${r.signal}` : `error ${r.error ?? '?'}`);
  const intact = !r.error && !r.signal && !r.garbled;
  // Definitive: exit 0 whose last stdout line is the full sha (the helper prints nothing after its verification passed).
  const stdoutLast = r.stdout.split('\n').filter((l) => l.trim() !== '').pop() ?? '';
  // Only two results are taken as received: exit 0 whose last stdout line is a full object ID of the repository's length
  // (verified match, 0) and exit 9 with such a sha line (verified mismatch, 17); a malformed ID (wrong length, or the all-zero
  // null ID) is not a result and goes to readback. Exit 10 is never taken from its text: it goes through readback like every
  // other outcome (settleCommit), which proves "no write" or reports `commit: unknown` with the observed SHA. The commit's real
  // subject (a commit-msg hook may have changed it) is read BEFORE the arbitration point by the bounded, asynchronous
  // readSubject; if that read fails, the line says so next to the requested message.
  if (intact && code === 0 && shaRe.test(stdoutLast)) {
    const sha = stdoutLast.slice(4);
    const read = await readSubject(repo, sha);
    // A group still alive after the bounded stop is reported by finish() after the subject, whatever the subject's length.
    await stopSubject();
    const subject = read ?? `could not read commit subject. Requested: ${message}`;
    await arbitrate();
    att.commit_sha = sha;
    finish(0, subject, { commit: sha.slice(0, 8), stepNumber: 7 });
  }
  if (intact && code === 9 && shaLine) {
    await arbitrate();
    att.commit_sha = shaLine.slice(4);
    finish(17, `commit-group=9 ${shaLine} commit remains in place and differs from the reviewed changes; ${lastLine}`, { stepNumber: 7 });
  }
  // Not definitive: stop the helper's group, read back, then 14/15 (no commit proven) or 15 commit: unknown.
  await settleCommit({ r });
}

// HEAD's branch (full ref name) before the commit window, or null when HEAD is detached (then readback can never prove that no
// commit was made, so every non-definitive result is `commit: unknown`). Any other failure is a git read error (15).
function currentBranch(repo) {
  const r = spawnSync('git', ['-C', repo, 'symbolic-ref', '-q', 'HEAD'], { env: gitEnv, encoding: 'utf8', timeout: 10000 });
  if (!r.error && r.status === 1 && r.stdout === '') return null;
  if (r.error || r.status !== 0 || !/^refs\/heads\/[^\n]+\n$/.test(r.stdout) || CNTRL.test(r.stdout.trimEnd())) throw new GitErr(['symbolic-ref']);
  return r.stdout.trimEnd();
}

// commit-group.sh in its own process group (detached: its PID is the group id), so the chain can stop the whole group.
// Resolves once with { code, signal, error, stdout, stderr, garbled }; garbled: a stream error or more than HELPER_MAX bytes.
function runHelper(args, env) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    let size = 0;
    let garbled = false;
    let done = false;
    const end = (v) => {
      if (done) return;
      done = true;
      resolve({ code: null, signal: null, error: null, ...v, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), garbled });
    };
    let child;
    try {
      child = spawn(path.join(SCRIPT_DIR, 'commit-group.sh'), args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (e) {
      end({ error: e.code ?? 'spawn' });
      return;
    }
    if (Number.isInteger(child.pid) && child.pid > 1) helperPgid = child.pid;
    const take = (arr) => (d) => {
      size += d.length;
      if (size > HELPER_MAX) garbled = true;
      else arr.push(d);
    };
    child.stdout.on('data', take(out));
    child.stderr.on('data', take(err));
    child.stdout.on('error', () => (garbled = true));
    child.stderr.on('error', () => (garbled = true));
    child.on('error', (e) => end({ error: e.code ?? 'spawn' }));
    child.on('close', (code, signal) => end({ code, signal }));
  });
}

// The helper's non-empty output lines (stdout then stderr), its last line that is not a `sha=` line, and the sha it reported
// (`UNVERIFIED sha=<full>` or `sha=<full>`), if any.
function helperLines(r) {
  const lines = `${r.stdout}${r.stderr}`.split('\n').filter((l) => l.trim() !== '');
  const last = lines.filter((l) => !l.startsWith('sha=')).pop() ?? '';
  const unvRe = new RegExp(`^UNVERIFIED sha=(${OIDHEX})(?: |$)`);
  const plainRe = new RegExp(`^sha=${OIDHEX}$`);
  const unv = lines.map((l) => unvRe.exec(l)?.[1]).find(Boolean);
  const plain = lines.find((l) => plainRe.test(l))?.slice(4);
  return { lines, last, sha: unv ?? plain ?? null };
}

main().catch(async (e) => {
  // An exception inside the commit window is not a result: it is settled by readback like any other unknown outcome.
  if (window7) {
    if (interrupted) return;
    await settleCommit({ why: `unexpected error: ${e?.message ?? e}` });
  }
  if (e instanceof GitErr) finish(15, e.message);
  finish(1, `unexpected error: ${e?.message ?? e}`);
});
