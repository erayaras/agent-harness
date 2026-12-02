// Policy hook for SessionStart, SubagentStart, PreToolUse and PostToolUse.
// Reads the trigger table (claude/policy/triggers.json), records which policy documents each agent
// has read in full, adds a note or refuses a call once while the document the action needs is not
// loaded, adds a trigger's reminder to every matching call it does not refuse, and appends every event to
// the load ledger.
// State lives in claim directories (mkdir is atomic): a topic is refused only by the call that wins its
// claim, and parallel identical calls also share one claim of the call itself.
// Coverage: the hook is a reminder for the command words and tool names in the table, not a guard; the
// rules apply whether or not it fires. A command built from variables or read from a file is not seen.
// Fail-open: any internal error, an unreadable table or unreadable state ends silently with exit 0
// and no output, so the hook never blocks a tool by accident.
// Overrides (tests): POLICY_TRIGGERS (table path); HOME decides where ~ in the table points.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendRecord, measurementFile, measurementMachine, withMeasurementLock, writerMode } from '../../scripts/measurements.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const writerVersion = (() => {
  try { return `sha256:${createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex')}`; }
  catch { return 'unknown'; }
})();
const home = process.env.HOME ?? '';
const expand = (p) => (p.startsWith('~/') ? join(home, p.slice(2)) : p);
const safe = (s) => String(s ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
const enc = (id) => id.replace(/\//g, '__');
const dec = (name) => name.replace(/__/g, '/');

// Four views of a Bash command for the command patterns: the command with ANSI-C quoting ($'...') decoded
// and the raw command, each once with backslash-newline spliced away as Bash does and once with newlines
// kept; all with quotes and backslashes removed, so quoting or escaping cannot split or hide a word. A
// trigger matches any view. The guarded patterns
// are words anywhere in a view (closed-safe): a mention in literal text is refused too, once per agent
// and context, and the agent clears that by reading the topic. A command built from variables is not seen.
const ANSI_C = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
// As Bash: an octal or hex escape is one byte, a decoded NUL ends the string, a bad escape gives nothing.
const decodeEscape = (e) => {
  try {
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8) & 0xff);
    if (e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e[0] === 'u' || e[0] === 'U') return String.fromCodePoint(parseInt(e.slice(1), 16));
  } catch {
    return '';
  }
  return ANSI_C[e] ?? e;
};
const decodeAnsiC = (cmd) =>
  cmd.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_, body) =>
    body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|.)/g, (m, e) => decodeEscape(e)).split('\0')[0],
  );
const unquote = (s) => s.replace(/['"\\]/g, '');
// Four views: ANSI-C decoded and raw, each with continuations spliced and with newlines kept.
const commandViews = (cmd) => {
  const decoded = decodeAnsiC(cmd);
  return [...new Set([decoded, cmd].flatMap((c) => [unquote(c.replace(/\\\n/g, '')), unquote(c)]))];
};

function main() {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const cfg = JSON.parse(readFileSync(process.env.POLICY_TRIGGERS ?? join(here, '..', 'policy', 'triggers.json'), 'utf8'));
  const policyRoot = resolve(expand(cfg.roots.policy));
  const skillsRoot = resolve(expand(cfg.roots.skills));
  const sid = safe(input.session_id);
  if (!sid) return;
  const isSub = Boolean(input.agent_id);
  const agentKey = isSub ? safe(input.agent_id) : 'main';
  const agentType = isSub ? safe(input.agent_type) || 'subagent' : 'main';
  const stateDir = join(expand(cfg.state), sid);
  const dir = (kind) => join(stateDir, `${agentKey}.${kind}`);
  mkdirSync(stateDir, { recursive: true });

  const ledger = (event, doc = '', trigger = '') => {
    try {
      const machine = measurementMachine();
      const path = measurementFile('policy-ledger', process.env, machine);
      const occurred_at = new Date().toISOString();
      const tool = safe(input.tool_name);
      withMeasurementLock(path, () => {
        if (writerMode('policy-ledger', machine).mode === 'tsv') {
          const row = [machine, occurred_at, sid.slice(0, 8), agentType, agentKey, event, doc, trigger, tool];
          appendFileSync(path, `${row.join('\t')}\n`);
          return;
        }
        if (writerVersion === 'unknown') console.error('policy measurement: writer version unavailable');
        const boundSession = process.env.MEASUREMENT_SESSION_ID;
        appendRecord('policy-ledger', {
          schema_version: 1, record_id: `policy-ledger:${randomUUID()}`, record_at: occurred_at,
          file_machine: machine, recording_machine: machine, executing_machine: machine,
          writer_name: 'claude/hooks/policy-trigger.mjs', writer_version: writerVersion, time_basis: 'observed',
          occurred_at, session_id: input.session_id, session_id_prefix: sid.slice(0, 8),
          agent_type: agentType, agent_id: agentKey, event, document: doc || null, trigger: trigger || null,
          tool: tool || null, job_id: !boundSession || boundSession === input.session_id ? process.env.MEASUREMENT_JOB_ID || null : null,
        });
      });
    } catch (error) {
      console.error(`policy measurement: ${error.message}`);
    }
  };
  // claim(kind, id): true when this call created the claim, false when it existed already.
  // Any other error throws, and the hook ends without output (fail-open).
  const claim = (kind, id) => {
    mkdirSync(dir(kind), { recursive: true });
    try {
      mkdirSync(join(dir(kind), enc(id)));
      return true;
    } catch (e) {
      if (e.code === 'EEXIST') return false;
      throw e;
    }
  };
  // Missing state is empty; any other read error throws (fail-open, never a refusal on bad state).
  const claims = (kind) => {
    try {
      return new Set(readdirSync(dir(kind)).map(dec));
    } catch (e) {
      if (e.code === 'ENOENT') return new Set();
      throw e;
    }
  };

  const docPath = (doc) => {
    if (doc === 'app-contract' && appFile) return appFile;
    // A reference file is `<owner>/<name>`: skills/<owner>/reference/<name>.md, else policy/<owner>/reference/<name>.md.
    if (doc.includes('/')) {
      const [owner, name] = doc.split('/');
      const ref = join(skillsRoot, owner, 'reference', `${name}.md`);
      return existsSync(ref) ? ref : join(policyRoot, owner, 'reference', `${name}.md`);
    }
    const skill = join(skillsRoot, doc, 'SKILL.md');
    if (existsSync(skill)) return skill;
    const nested = join(policyRoot, doc, `${doc}.md`);
    if (existsSync(nested)) return nested;
    return join(policyRoot, `${doc}.md`);
  };
  // The fleet app contract (triggers.json → startDocs.appContract): a path is in a fleet app repo when the
  // root of its git checkout (the nearest folder at or above the path's real location, links resolved, the
  // last component too, that
  // holds .git; a path not created yet counts from its nearest existing folder) lies below the real HOME and
  // its AGENTS.md has a line that is exactly the marker (the app files import the contract with it). The
  // note is optional: a bad table entry or any lookup error means "not in one" and never drops other notes.
  const app = typeof cfg.startDocs.appContract?.file === 'string' && typeof cfg.startDocs.appContract?.marker === 'string' ? cfg.startDocs.appContract : null;
  const appFile = app ? resolve(expand(app.file)) : null;
  const inAppRepo = (start) => {
    try {
      if (!app || typeof start !== 'string' || !start || !statSync(appFile).isFile()) return false;
      const realHome = realpathSync(home);
      let d = resolve(expand(start));
      while (!existsSync(d) && dirname(d) !== d) d = dirname(d);
      for (d = realpathSync(d); d.startsWith(realHome + sep); d = dirname(d)) {
        if (existsSync(join(d, '.git'))) return readFileSync(join(d, 'AGENTS.md'), 'utf8').split('\n').some((l) => l.trim() === app.marker);
      }
      return false;
    } catch {
      return false;
    }
  };
  const docId = (filePath) => {
    if (typeof filePath !== 'string' || !filePath.endsWith('.md')) return null;
    const abs = resolve(expand(filePath));
    if (abs === appFile) return 'app-contract';
    for (const root of [skillsRoot, policyRoot]) {
      if (!abs.startsWith(root + sep)) continue;
      const parts = abs.slice(root.length + 1).replace(/\.md$/, '').split(sep);
      if (parts.length === 1) return parts[0];
      if (parts.length === 2 && (parts[1] === 'SKILL' || parts[1] === parts[0])) return parts[0];
      if (parts.length === 3 && parts[1] === 'reference') return `${parts[0]}/${parts[2]}`;
      return parts.join('/');
    }
    return null;
  };

  const event = input.hook_event_name;
  const tool = String(input.tool_name ?? '');
  const ti = input.tool_input ?? {};

  if (event === 'SessionStart') {
    if (isSub) return;
    const source = safe(input.source) || 'startup';
    if (source === 'compact' || source === 'clear') {
      // Loaded documents, notes and document refusals start again; live refusals ('always') stay once per agent.
      const stamp = Date.now();
      for (const kind of ['loaded', 'denied', 'noted', 'passed']) {
        if (existsSync(dir(kind))) renameSync(dir(kind), `${dir(kind)}.${source}-${stamp}`);
      }
    }
    ledger('session-start', '', source);
    const modes = Object.entries(cfg.startDocs.modes)
      .map(([doc, when]) => `${docPath(doc)} (${when})`)
      .join('; ');
    const start = cfg.startDocs.main.map(docPath).join(', ');
    const core = `${docPath('core')} if its text is not in your context (CLAUDE.md imports it), then `;
    const alt = Object.entries(cfg.startDocs.instead ?? {})
      .map(([doc, who]) => `${who}: read ${docPath(doc)} instead of all of these.`)
      .concat(Object.entries(cfg.startDocs.also ?? {}).map(([doc, when]) => `${when}: also read ${docPath(doc)}.`))
      .join(' ');
    const lead =
      source === 'compact'
        ? 'Compaction dropped the policy documents you had loaded. Before going on, read again'
        : 'Before any work, read';
    const appNote = inAppRepo(input.cwd)
      ? ` This folder is in a fleet app repo: also read ${appFile} (the rules every change in every app needs).`
      : '';
    out({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: `${lead}, one Read call each: ${core}${start}, and the one mode document that fits the session now: ${modes}. ${alt}${appNote} Read other policy documents when the work needs them (rule index in CLAUDE.md); the policy hook names them when a matching command runs.`,
      },
    });
    return;
  }

  if (event === 'SubagentStart') {
    ledger('subagent-start');
    return;
  }

  // A document counts as loaded only after a successful, whole Read or a successful Skill call.
  if (event === 'PostToolUse') {
    if (tool === 'Read') {
      const id = docId(ti.file_path);
      if (!id) return;
      if (ti.offset !== undefined || ti.limit !== undefined) {
        ledger('read-partial', id);
        return;
      }
      claim('loaded', id);
      ledger('read', id);
    } else if (tool === 'Skill' && typeof ti.skill === 'string' && ti.skill.startsWith(cfg.skillPrefix)) {
      const id = ti.skill.slice(cfg.skillPrefix.length);
      claim('loaded', id);
      ledger('skill', id);
    }
    return;
  }

  if (event !== 'PreToolUse' || tool === 'Read' || tool === 'Skill') return;
  const commands = tool === 'Bash' && typeof ti.command === 'string' ? commandViews(ti.command) : [];
  const path = ['Write', 'Edit', 'NotebookEdit'].includes(tool) && typeof ti.file_path === 'string' ? resolve(expand(ti.file_path)) : null;
  const hits = (patterns, text) => text !== null && (patterns ?? []).some((p) => new RegExp(p).test(text));
  // A trigger with `input` matches only when every named tool_input field is a string its patterns match.
  const fields = (t) => Object.entries(t.input ?? {}).every(([k, patterns]) => typeof ti[k] === 'string' && hits(patterns, ti[k]));
  const matched = cfg.triggers.filter((t) => (commands.some((c) => hits(t.command, c)) || hits(t.path, path) || hits(t.tool, tool)) && fields(t));
  // A Write or Edit inside a fleet app repo needs the app contract: a note once while it is unread.
  if (path && inAppRepo(path)) matched.push({ id: 'app-contract-edit', doc: 'app-contract', action: 'note' });
  if (matched.length === 0) return;

  const loaded = claims('loaded');
  // A summary document stands in for the topics it repeats (triggers.json → satisfies).
  for (const [doc, topics] of Object.entries(cfg.satisfies ?? {})) {
    if (loaded.has(doc)) for (const t of topics) loaded.add(t);
  }
  if (!isSub) {
    loaded.add('core');
    loaded.add('main-core');
  }

  // A call is refused at most once and each unread topic at most once per context (a live change: once per
  // agent for the session); a refusal names the matched topics that call wins.
  const guarded = matched.filter((m) => m.action === 'deny-once' && (m.always || !loaded.has(m.doc)));
  // One refusal per call: the call itself (tool and input) is claimed atomically (`denied/@<hash>`), so of
  // parallel identical calls exactly one is refused and its retry passes. The winner then claims each topic
  // and names only the topics it wins, so calls with different input never refuse the same topic twice.
  const done = new Set([...claims('denied'), ...claims('always')]);
  const pending = guarded.filter((t) => !done.has(t.id));
  for (const t of guarded) if (done.has(t.id) && !loaded.has(t.doc)) ledger('retry-unread', t.doc, t.id);
  let refused = [];
  const callKey = `@${createHash('sha256').update(`${tool}\0${JSON.stringify(ti)}`).digest('hex').slice(0, 24)}`;
  if (pending.length > 0 && claim('denied', callKey)) {
    for (const t of pending) {
      if (claim(t.always ? 'always' : 'denied', t.id)) {
        ledger('deny', t.doc, t.id);
        refused.push(t);
      } else if (!loaded.has(t.doc)) ledger('retry-unread', t.doc, t.id);
    }
  } else for (const t of pending) if (!loaded.has(t.doc)) ledger('retry-unread', t.doc, t.id);
  if (refused.length > 0) {
    const docs = [...new Set(refused.filter((t) => !t.reason).map((t) => docPath(t.doc)))];
    const reason = [
      ...refused.filter((t) => t.reason).map((t) => t.reason.replaceAll('{doc}', docPath(t.doc))),
      ...(docs.length
        ? [`Policy hook (deny-once): this call needs ${docs.join(', ')}, which this agent has not read in full. Read each with one Read call, then retry the same call; it will not be refused again in this context.`]
        : []),
    ].join(' ');
    out({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    return;
  }

  const notes = [];
  for (const t of matched) {
    if (loaded.has(t.doc)) {
      if (claim('passed', t.id)) ledger('pass-loaded', t.doc, t.id);
      continue;
    }
    if (t.action !== 'note' || !claim('noted', t.id)) continue;
    ledger('note', t.doc, t.id);
    notes.push(docPath(t.doc));
  }
  // A reminder is added to every matching call that is not refused, whether or not its document is loaded.
  const lines = matched.filter((t) => typeof t.reminder === 'string').map((t) => t.reminder);
  if (notes.length > 0) {
    const list = [...new Set(notes)].join(', ');
    lines.unshift(`Policy hook: this kind of action is covered by ${list}, which this agent has not read. Read it before the next such step (one Read call each).`);
  }
  if (lines.length > 0) out({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: lines.join('\n') } });
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}

try {
  main();
} catch {
  // fail-open
}
process.exit(0);
