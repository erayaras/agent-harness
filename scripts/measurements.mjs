import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, fstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmdirSync, statSync, unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function measurementsDir(env = process.env) {
  return resolve(env.MEASUREMENTS_DIR || join(homedir(), 'Projects/measurements'));
}

export function measurementHost() {
  const options = { encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL' };
  return process.platform === 'darwin'
    ? execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], options).trim()
    : execFileSync('hostname', [], options).trim();
}

export class UnknownMeasurementHostError extends Error {}

export function measurementMachine(env = process.env) {
  const host = measurementHost();
  const config = join(measurementsDir(env), 'machines.json');
  const machines = JSON.parse(readFileSync(config, 'utf8'));
  const machine = Object.hasOwn(machines, host) && machines[host];
  if (typeof machine !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(machine) ||
      host === 'REPLACE-WITH-MAC-MINI-LOCALHOSTNAME') {
    throw new UnknownMeasurementHostError(`Unknown measurement host ${host}; configure ${config}`);
  }
  return machine;
}

export function measurementFile(source, env = process.env, machine = measurementMachine(env)) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(source)) throw new Error(`Invalid measurement source: ${source}`);
  return join(measurementsDir(env), source, `${machine}.tsv`);
}

export function measurementFiles(source, env = process.env) {
  const folder = join(measurementsDir(env), source);
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-z0-9][a-z0-9-]*\.tsv$/.test(entry.name))
      .map(entry => join(folder, entry.name)).sort();
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function withMeasurementLock(file, fn) {
  mkdirSync(dirname(file), { recursive: true });
  const lock = `${file}.lock`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let elapsed = 0; ; elapsed += 50) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (elapsed >= 30_000) throw new Error(`${lock} has been held for 30 s; remove it if no measurement writer is running`);
      Atomics.wait(wait, 0, 0, 50);
    }
  }
  try {
    return fn();
  } finally {
    rmdirSync(lock);
  }
}

const ioScript = fileURLToPath(new URL('measurements_io.py', import.meta.url));

function recordJson(value) {
  return JSON.stringify(value, function (key, item) {
    const original = this[key];
    if (original !== item || item === undefined || typeof item === 'function' ||
        typeof item === 'symbol' || (typeof item === 'number' && !Number.isFinite(item))) {
      throw new TypeError('Measurement payload must contain only JSON values');
    }
    return item;
  });
}

function runIo(command, kind, { root = measurementsDir(), diagnostic, ...options }, payload) {
  const args = [ioScript, command, '--kind=' + kind, '--root=' + root];
  if (diagnostic) args.push('--diagnostics-json');
  const writing = command === 'append' || command === 'append-batch';
  if (writing) {
    const { deadlineMs = 0, durable = false } = options;
    if (!Number.isInteger(deadlineMs) || deadlineMs < 0 || deadlineMs > 30_000) {
      throw new RangeError('deadlineMs must be an integer in 0..30000');
    }
    args.push('--deadline-ms=' + deadlineMs);
    if (durable) args.push('--durable');
  }
  if (command === 'validate' && options.partition != null) args.push('--partition=' + options.partition);
  if (command === 'read') {
    const { from, to, fileMachines, includeUndated, strict } = options;
    const bound = value => value instanceof Date ? value.toISOString() : value;
    if (from != null) args.push('--from=' + bound(from));
    if (to != null) args.push('--to=' + bound(to));
    if (fileMachines?.length === 0) args.push('--no-machines');
    for (const machine of fileMachines ?? []) args.push('--machine=' + machine);
    if (includeUndated) args.push('--include-undated');
    if (strict) args.push('--strict');
    args.push('--with-source');
  }
  const batchSize = command === 'append-batch' && Array.isArray(payload) ? payload.length : 1;
  const result = spawnSync('/usr/bin/python3', args, {
    input: payload === undefined ? '' : recordJson(payload),
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    timeout: writing ? 5_000 + batchSize * ((options.deadlineMs ?? 0) + 1_000) : undefined,
    killSignal: 'SIGKILL',
  });
  const errors = [];
  for (const line of (result.stderr ?? '').split('\n').filter(Boolean)) {
    if (diagnostic && line.startsWith('{')) diagnostic(JSON.parse(line));
    else errors.push(line);
  }
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(errors.join('\n') || 'Measurement process exited with ' + (result.signal ?? result.status));
  }
  if (errors.length) console.error(errors.join('\n'));
  return result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function appendRecord(kind, record, options = {}) {
  return runIo('append', kind, options, record)[0];
}

export function appendRecords(kind, records, options = {}) {
  return runIo('append-batch', kind, options, records);
}

export function validateRecord(kind, record, options = {}) {
  runIo('validate', kind, options, record);
  return record;
}

// Match Path.resolve(): preserve component spelling and resolve links before "..".
function physicalPath(path, parent = process.cwd(), activeLinks = new Set()) {
  if (isAbsolute(path)) parent = sep;
  for (const part of path.split(sep)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parent = dirname(parent);
      continue;
    }
    const entry = join(parent, part);
    let target;
    try {
      target = readlinkSync(entry);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) throw error;
      parent = entry;
      continue;
    }
    if (activeLinks.has(entry)) throw new Error('Symlink loop at ' + entry);
    activeLinks.add(entry);
    parent = physicalPath(target, parent, activeLinks);
    activeLinks.delete(entry);
  }
  return parent;
}

function markerKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function markerTimestamp(value) {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,6})?(Z|([+-])([0-9]{2}):([0-9]{2}))$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  if (!year || hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false;
  const offset = match[7] === 'Z' ? 0 : Number(match[9]) * 60 + Number(match[10]);
  if (offset >= 1440) return false;
  date.setUTCHours(hour, minute + (match[8] === '-' ? offset : -offset), second);
  return date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
}

function decodeMarker(data) {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  const integers = new WeakMap();
  const marker = JSON.parse(raw, function (key, value, context) {
    if (typeof value === 'number' && /^-?[0-9]+$/.test(context.source)) {
      if (!integers.has(this)) integers.set(this, new Map());
      integers.get(this).set(key, context.source);
    }
    return value;
  });
  // JSON.parse collapses duplicate members. Check keys in each object after syntax validation.
  const objects = [];
  for (const [token, key] of raw.matchAll(/("(?:[^"\\]|\\.)*")[ \t\r\n]*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (key !== undefined) {
      const name = JSON.parse(key);
      const members = objects[objects.length - 1];
      if (members.has(name)) throw new Error(`Duplicate JSON member ${JSON.stringify(name)}`);
      members.add(name);
    } else if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
  }
  if (!markerKeys(marker, ['mode', 'writer_generation', 'switched_at', 'legacy'])) {
    throw new Error('Marker keys must be exactly legacy, mode, switched_at, writer_generation');
  }
  if (marker.mode !== 'tsv' && marker.mode !== 'jsonl') throw new Error('Invalid marker mode');
  if (!integers.get(marker)?.has('writer_generation') || marker.writer_generation < 1) {
    throw new Error('writer_generation must be a positive integer');
  }
  if (!markerTimestamp(marker.switched_at)) throw new Error('Read bounds require a real timestamp with a UTC offset');
  const seal = marker.legacy;
  if (seal !== null) {
    const numbers = integers.get(seal);
    const hash = numbers?.get('sha256') ?? seal?.sha256;
    if (!markerKeys(seal, ['path', 'bytes', 'sha256']) || typeof seal.path !== 'string' ||
        !numbers?.has('bytes') || seal.bytes < 0 || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
      throw new Error('legacy must be null or {path, bytes, sha256}');
    }
  }
  return marker;
}

// The recorder's switch marker (contract §5.2). Keep validation in parity with measurements_io.py.
export function writerMode(kind, fileMachine, { root } = {}) {
  for (const name of [kind, fileMachine]) {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new Error(`Invalid measurement name ${JSON.stringify(name)}`);
    }
  }
  root = physicalPath(root || process.env.MEASUREMENTS_DIR || homedir() + sep + 'Projects/measurements');
  const state = physicalPath(process.env.MEASUREMENTS_IO_STATE || homedir() + sep + '.local/state/measurements-io');
  const fromRoot = relative(root, state);
  if (!fromRoot || (fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot))) {
    throw new Error('Measurement state must be outside the measurement repository');
  }
  const digest = createHash('sha256').update(root).digest('hex');
  const path = join(state, digest, 'markers', kind, fileMachine + '.json');
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return { mode: 'tsv', writer_generation: null, switched_at: null, legacy: null };
    throw new Error(`Cannot read marker ${path}: ${error.message}`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`Marker ${path} is not a regular file`);
    return decodeMarker(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

export function readKind(kind, options = {}) {
  return runIo('read', kind, options).map(({ record, source }) =>
    Object.defineProperty(record, 'source', { value: source }));
}

export function nativeBuildOutcome(receipt) {
  const fields = receipt?.trim().split(' ');
  if (fields?.length !== 5 || fields.some(field => !/^[a-zA-Z_]+$/.test(field))) return null;
  const [origin, kind, phase, started, signal] = fields;
  if (!['true', 'false', 'null'].includes(started)) return null;
  return {
    failure_origin: origin === 'null' ? null : origin,
    outcome_evidence: { kind, phase: phase === 'null' ? null : phase },
    command_started: started === 'null' ? null : started === 'true',
    signal: signal === 'null' ? null : signal,
  };
}

function xcodeReportedCodeFailure(bundle, source, started, ended) {
  if (!/^\d+$/.test(started) || !/^\d+$/.test(ended)) return false;
  try {
    const result = JSON.parse(execFileSync('/usr/bin/xcrun',
      ['xcresulttool', 'get', 'build-results', '--path', bundle, '--compact'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, maxBuffer: 1024 * 1024 }));
    if (result.status !== 'failed' || !Number.isFinite(result.startTime) || !Number.isFinite(result.endTime)
      || result.startTime < Number(started) || result.endTime < result.startTime || result.endTime >= Number(ended) + 1
      || !Array.isArray(result.errors) || result.errors.length === 0 || result.errorCount !== result.errors.length) return false;
    const root = realpathSync(source) + sep;
    return result.errors.every(issue => {
      if (issue.className !== 'DVTTextDocumentLocation') return false;
      const location = new URL(issue.sourceURL);
      const line = new URLSearchParams(location.hash.slice(1)).get('StartingLineNumber');
      if (!/^\d+$/.test(line)) return false;
      const file = realpathSync(fileURLToPath(location));
      const extension = extname(file).toLowerCase();
      const compilerIssue = (issue.issueType === 'Semantic Issue' && /^\.(c|cc|cpp|cxx|h|hpp|m|mm)$/.test(extension))
        || (issue.issueType === 'Swift Compiler Error' && extension === '.swift');
      return compilerIssue && file.startsWith(root) && statSync(file).isFile();
    });
  } catch {
    return false;
  }
}

export function publishNativeBuild({ header, raw, record }) {
  const kind = 'native-builds';
  const machine = record.file_machine;
  const target = measurementFile(kind, process.env, machine);
  return withMeasurementLock(target, () => {
    if (writerMode(kind, machine).mode === 'jsonl') return appendRecord(kind, record);
    const prefix = statSync(target, { throwIfNoEntry: false })?.size ? '' : `machine\t${header}\n`;
    appendFileSync(target, Buffer.concat([Buffer.from(prefix + machine + '\t'), Buffer.from(raw, 'base64')]));
  });
}

function optionalFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

function stageNativeOutcome(args) {
  const directory = process.env.MEASUREMENT_NATIVE_RESULT_DIR;
  const draftPath = directory && join(directory, 'measurement');
  let draft, outcome;
  if (directory) {
    try {
      const staged = optionalFile(draftPath);
      if (staged) draft = JSON.parse(staged);
      outcome = nativeBuildOutcome(optionalFile(join(directory, 'build')));
    } catch (error) {
      console.error(`measurements: cannot read the native build receipt: ${error.message}`);
    }
  }
  if (!outcome && !process.env.MEASUREMENT_NATIVE_OUTCOME && !draft) return;
  const { failure_origin, outcome_evidence, command_started, signal } = draft?.record || {};
  outcome = (draft && { failure_origin, outcome_evidence, command_started, signal }) || outcome
    || nativeBuildOutcome(process.env.MEASUREMENT_NATIVE_OUTCOME);
  if (!outcome?.outcome_evidence) {
    console.error('measurements: rejected native build disposition');
    outcome = nativeBuildOutcome('unknown disposition_rejected null null null');
  }
  const rawStatus = args[4];
  const status = /^\d+$/.test(rawStatus) ? Number(rawStatus) : null;
  const caught = args.find(value => value.startsWith('signal='))?.slice(7) || outcome.signal;
  if (caught) {
    outcome = {
      ...outcome,
      failure_origin: 'execution_failure',
      outcome_evidence: { kind: 'signal', phase: outcome.outcome_evidence.phase },
      signal: caught,
    };
  } else if (outcome.outcome_evidence.kind === 'success' && status !== 0) {
    outcome = nativeBuildOutcome('execution_failure release_failed release true null');
  }
  args.push(
    `failure_origin=${outcome.failure_origin}`,
    `evidence_kind=${outcome.outcome_evidence.kind}`,
    `evidence_phase=${outcome.outcome_evidence.phase}`,
    `command_started=${outcome.command_started}`,
    `signal=${outcome.signal ?? ''}`,
  );
  if (draft) {
    // The gate's finalization selects the disposition once. The native publisher owns its own lock and exit.
    const fd = openSync(draftPath, 'r');
    try {
      const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--native-publish',
        JSON.stringify(outcome), String(status)], { detached: true, stdio: [fd, 'ignore', 2] });
      child.on('error', error => console.error(`measurements: native build publisher: ${error.message}`));
      child.unref();
    } finally {
      closeSync(fd);
    }
  }
  if (directory && status !== 78 && process.env.MEASUREMENT_NATIVE_KEEP_RESULT !== '1') {
    for (const filename of ['measurement', 'build', 'store']) {
      try { unlinkSync(join(directory, filename)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    rmdirSync(directory);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [source, appendSource, header, rowMachine] = process.argv.slice(2);
    if (source === '--xcode-diagnostics') {
      if (xcodeReportedCodeFailure(...process.argv.slice(3))) console.log('reported_result build_diagnostics build true null');
      else process.exitCode = 1;
    } else if (source === '--native-publish') {
      const draft = JSON.parse(readFileSync(0, 'utf8'));
      Object.assign(draft.record, JSON.parse(appendSource), { exit_code: JSON.parse(header) });
      if (draft.record.signal) draft.record.failure_class = 'signal';
      publishNativeBuild(draft);
    } else if (source === '--root') console.log(measurementsDir());
    else if (source === '--gate') {
      const args = process.argv.slice(3);
      const command = args[0];
      const mode = args[1];
      if (command === 'stage') {
        try { stageNativeOutcome(args); } catch (error) {
          console.error(`measurements: native build handoff: ${error.message}`);
        }
      }
      if ((command === 'identity' || command === 'observation-identity') && !args[1])
        args[1] = measurementMachine();
      if (command === 'recover') {
        let recorder = '';
        if (mode !== 'detached-local') {
          try { recorder = measurementMachine(); } catch (error) { console.error(error.message); }
        }
        args.splice(1, 0, recorder);
        while (args.length < 6) args.push('');
      }
      const python = ['/usr/bin/python3', [fileURLToPath(new URL('gate-ledger.py', import.meta.url)), measurementsDir(), ...args]];
      if (command === 'recover' && (mode === 'detached' || mode === 'detached-local')) {
        const child = spawn(...python, { detached: true, stdio: 'ignore' });
        child.on('error', error => console.error(`measurements: ${error.message}`));
        child.unref();
      } else {
        // A finish and a caller observation publish a record under the ledger's locks.
        const timeout = command === 'finish' || command === 'observe' ? 30_000 : command === 'recover' ? 22_000 : 2_000;
        const result = spawnSync(...python, { stdio: 'inherit', timeout, killSignal: 'SIGKILL' });
        if (command === 'identity' && result.status !== 0 && process.env.MEASUREMENT_NATIVE_RESULT_DIR
          && process.env.GATE_RECORD_RC) {
          // After the gate has fixed its exit status, native accounting can still publish without a gate token.
          try {
            stageNativeOutcome(['stage', '', '', '', process.env.GATE_RECORD_RC, '', '',
              `signal=${process.env.GATE_RECORD_SIGNAL ?? ''}`]);
          } catch (error) {
            console.error(`measurements: native build handoff: ${error.message}`);
          }
        }
        if (result.error?.code === 'ETIMEDOUT') throw new Error(`gate ledger ${command} timed out after ${timeout / 1000} s`);
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
      }
    } else if (source === '--append') {
      if (appendSource === 'gate-queue') throw new Error('gate-queue requires an execution record');
      // Shell callers supply one TSV row on stdin and omit the machine field from both the header and row.
      const machine = measurementMachine();
      const file = measurementFile(appendSource, process.env, machine);
      const row = readFileSync(0);
      withMeasurementLock(file, () => {
        const firstLine = header && !statSync(file, { throwIfNoEntry: false })?.size
          ? `machine\t${header}\n` : '';
        appendFileSync(file, Buffer.concat([Buffer.from(`${firstLine}${rowMachine || machine}\t`), row]));
      });
    } else {
      const machine = measurementMachine();
      console.log(source === '--machine' ? machine : `${machine}\t${measurementFile(source, process.env, machine)}`);
    }
  } catch (error) {
    console.error(`measurements: ${error.message}`);
    process.exitCode = 1;
  }
}
