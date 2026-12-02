// Balance count of one API provider, shared by every session. A reading is a balance read on the provider's billing
// page or given by the user; the count is the latest reading less that provider's spend the cost ledger booked
// after it, less the open reservations. The entry points are openai-balance.mjs (with the $20 floor: rule
// `~/Projects/agent-config/claude/policy/role-main-session/reference/subagents-and-models.md` › "API first for bulk text work") and claude-balance.mjs (no floor, user
// decision 24 Nov 2026: the count measures how well the ledger matches the Console balance, it gates nothing).
//   checkpoint USD --source page|user [--at ISO] [--cause TEXT]  the first reading, or a new one after a blocked count
//   verify USD --source page|user [--at ISO]                     compare the count at that time with a new reading, record it
//   show                                                          the count (OpenAI exits 0 if usable under the ordinary $20 floor)
//   reserve USD --job NAME [--below-floor-authority TEXT]          OpenAI: decide admission and hold the estimate for one job
// An authorized OpenAI reservation may use an initial reading and may leave a count as low as $0.
//   release --job NAME                                            OpenAI: drop it once the command's spend is booked
// A reading's state: initial (not verified yet), ok (verified), blocked (more than $2 below the count), cleared (a new
// reading after a blocked one, with its cause), measured (Claude: a reading compared with the count, not judged).
// Ordinary OpenAI reservations require an ok or cleared reading. The Claude count is never judged: a Message Batches charge is
// made when the batch runs and booked when its results are collected, and no file shows a batch that ran but is not
// collected yet, so no comparison can be called right. Its `verify` records the reading and prints the difference
// with the batch and unpriced rows in the interval; its `show` exits 0 whenever a count can be computed.
import { appendFileSync, existsSync, globSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { measurementsDir, readKind } from '../../scripts/measurements.mjs';
import { apiLedgerFiles, claudeCost, openaiCost } from './core.mjs';

const MISMATCH = 2;
const READ_HEADER = 'at\tusd\tsource\tstate\tnote', RES_HEADER = 'at\tjob\tusd';
const USABLE = new Set(['ok', 'cleared']);
const LOGS = `${process.env.HOME}/Projects/follow-ups/in-flight/logs`;
const DOLLARS = /^\d{1,7}(\.\d{1,4})?$/;

// Each provider: its ledger provider column, how one of its ledger rows is priced (null: unpriced; the fields are
// the ledger columns), its floor (null: none), whether its count is judged (ok/blocked, usable, reservations),
// whether its input count holds the cache tokens, the one key whose rows it counts (none: every key) and its
// readings file.
export const PROVIDERS = {
  openai: {
    name: 'OpenAI', tool: 'openai-balance.mjs', ledger: 'openai', floor: 20, judged: true, cacheInInput: true,
    file: process.env.OPENAI_BALANCE_FILE ?? `${LOGS}/openai-balance.tsv`,
    // Image rows by their booked amount; text rows priced again from their tokens with the catalog's tariff (a model
    // it does not list stays unpriced).
    price: ({ model, cost_usd, input_tokens: input, cache_read_tokens: cached, cache_write_tokens: written, output_tokens: output }) => {
      if (model?.startsWith('gpt-image-')) return cost_usd <= 9_999_999.9999 ? cost_usd : null;
      return openaiCost({ input_tokens: input, output_tokens: output, input_tokens_details: { cached_tokens: cached, cache_write_tokens: written } }, model ?? '');
    },
  },
  claude: {
    name: 'Claude', tool: 'claude-balance.mjs', ledger: 'anthropic', floor: null, judged: false, cacheInInput: false,
    // The Console balance is the organization of key B; key A belongs to another organization, which had no credit
    // when this count began (measured 24 Nov 2026), so its rows are not this balance's spend.
    key: 'B',
    file: process.env.CLAUDE_BALANCE_FILE ?? `${LOGS}/claude-balance.tsv`,
    // Rows priced again from their tokens with the model's price (Message Batches at half); a row the tool booked
    // as unpriced (a fallback served it) or of a model not priced here stays unpriced.
    batch: (row) => row.mode === 'batch',
    price: ({ model, mode, cost_usd, input_tokens: input, cache_read_tokens: cached, cache_write_tokens: written, output_tokens: output }) => {
      if (cost_usd === null) return null;
      return claudeCost({ input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: written, output_tokens: output }, model, mode === 'batch');
    },
  },
};

// A stop is thrown, never exited on the spot, so a held lock is always released first.
class Stop extends Error { constructor(m, code) { super(m); this.code = code; } }
const die = (m, code = 2) => { throw new Stop(m, code); };
const clean = (s) => String(s ?? '').replace(/[\t\n]/g, ' ');

function rows(path, header) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  const lines = raw.split('\n');
  if (lines[0] !== header) die(`${path} does not start with the header "${header.replace(/\t/g, '\\t')}"`);
  if (!raw.endsWith('\n')) die(`${path} ends in an incomplete line; repair it by hand`);
  return lines.slice(1, -1).map((l) => l.split('\t'));
}
// A time is trusted only in the exact form toISOString writes; an amount only as plain digits.
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const isTime = (s) => ISO.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;
// Money is compared in whole hundredths of a cent; spend is rounded up, so the count never rounds in our favour.
const units = (usd) => Math.round(usd * 1e4);
const spendUnits = (usd) => Math.ceil(usd * 1e4 - 1e-6);
// Amounts: at most 7 whole digits (under $10M, so every sum stays a safe integer in units) and 4 decimals; a
// balance reading is stored, and so accepted, at 2 decimals.
const READING = /^\d{1,7}(\.\d{1,2})?$/;
// The states each kind of count writes: a judged count never reads `measured`, an unjudged one never `blocked` or
// `cleared` (its `ok` rows are from before it stopped being judged, 24 Nov 2026).
const JUDGED_STATES = new Set(['initial', 'ok', 'blocked', 'cleared']), UNJUDGED_STATES = new Set(['initial', 'ok', 'measured']);
const COUNT = /^\d+$/;

function ledgerPosition(row) {
  const legacy = /^tsv:(api-ledger\/[^:]+\.tsv):(\d+):/.exec(row.record_id ?? '');
  return legacy ? { path: legacy[1], line: Number(legacy[2]) } : row.source;
}

// Only rejected legacy rows need their original fields for the preexisting window and key rules.
// JSONL corruption and unreadable sources always make the balance unavailable.
function balanceLedger(root) {
  const issues = [];
  const options = { root, diagnostic: issue => issues.push(issue) };
  let entries;
  try {
    entries = readKind('api-ledger', { ...options, strict: true });
  } catch (error) {
    if (issues.at(-1)?.code !== 'legacy-reject') throw error;
    issues.length = 0;
    entries = readKind('api-ledger', options);
  }
  const rejected = new Map();
  for (const { code, path, line, offset, message } of issues) {
    if (code === 'legacy-non-data' && line === 1 && message === 'header') continue;
    if (code !== 'legacy-reject' && code !== 'legacy-non-data') {
      const detail = code.endsWith('torn-tail') ? 'ends in an incomplete line (an interrupted write)' : `${code}: ${message}`;
      throw new Error(`the cost ledger ${path}:${line ?? '?'} (byte ${offset}) ${detail}`);
    }
    if (!rejected.has(path)) rejected.set(path, readFileSync(join(root, path)));
    const raw = rejected.get(path);
    const [machine, booked_at, , , , , provider, model, mode, key_label, ...rest] = raw.subarray(offset, raw.indexOf(10, offset)).toString('utf8').split('\t');
    const [input, cached, written, output, amount, attempt_id] = rest;
    entries.push({
      booked_at, provider, model, mode, key_label, attempt_id,
      badShape: !machine || rest.length !== 6,
      badTokens: ![input, cached, written, output].every(token => COUNT.test(token ?? '')),
      input_tokens: Number(input), cache_read_tokens: Number(cached), cache_write_tokens: Number(written), output_tokens: Number(output),
      cost_usd: DOLLARS.test(amount ?? '') ? Number(amount) : null,
      source: { path, line },
    });
  }
  return entries.sort((a, b) => {
    const time = (a.booked_at ?? '').localeCompare(b.booked_at ?? '');
    if (time) return time;
    const first = ledgerPosition(a), second = ledgerPosition(b);
    return first.path.localeCompare(second.path) || first.line - second.line;
  });
}

export function run(P, argv) {
  const FILE = P.file;
  const RES = FILE.replace(/\.tsv$/, '') + '-reservations.tsv';
  const FLOOR = P.floor;
  const STATES = P.judged ? JUDGED_STATES : UNJUDGED_STATES;

  function readings() {
    return rows(FILE, READ_HEADER).map((row, i) => {
      const malformed = () => die(`${FILE} line ${i + 2} is malformed; repair it by hand`);
      if (row.length !== 5) malformed();
      const [at, usd, source, state, note] = row;
      if (!isTime(at) || !READING.test(usd ?? '') || !['page', 'user'].includes(source) || !STATES.has(state)) malformed();
      return { at, usd: Number(usd), source, state, note };
    });
  }
  function reservations() {
    return rows(RES, RES_HEADER).map(([at, job, usd, authority, ...extra], i) => {
      const malformed = () => die(`${RES} line ${i + 2} is malformed; repair it by hand`);
      if (!isTime(at) || !job || !DOLLARS.test(usd ?? '') || extra.length) malformed();
      let belowFloorAuthority;
      if (authority !== undefined) {
        try { belowFloorAuthority = JSON.parse(authority); } catch { malformed(); }
        if (typeof belowFloorAuthority !== 'string' || !belowFloorAuthority.trim()) malformed();
      }
      return { at, job, usd: Number(usd), belowFloorAuthority };
    });
  }
  // Keep the original header and first three fields for existing readers.
  const reservationLine = ({ at, job, usd, belowFloorAuthority }) =>
    `${at}\t${job}\t${usd.toFixed(4)}${belowFloorAuthority === undefined ? '' : `\t${JSON.stringify(belowFloorAuthority)}`}\n`;

  // The provider's spend booked in (since, until]. A missing ledger, a wrong header, a torn last line, a row whose
  // time is not trusted (it cannot be shown to predate the reading) or a malformed row after the reading makes the
  // count unavailable. Rows of another width before the reading are left alone.
  function spent(since, until) {
    const root = measurementsDir();
    let entries;
    try {
      const files = apiLedgerFiles();
      entries = balanceLedger(root);
      if (!entries.length && !files.length && !globSync('api-ledger/*/api-ledger.*.????-??-??.jsonl', { cwd: root })
        .some(file => statSync(join(root, file), { throwIfNoEntry: false })?.isFile())) {
        return { error: 'the cost ledger is missing' };
      }
    } catch (error) {
      if (P.judged && error.code) throw error;
      return { error: error.message };
    }
    let usd = 0, unpriced = 0, batch = 0, n = 0, malformed = 0;
    const seen = new Set();
    for (const row of entries) {
      const { booked_at: at, provider, key_label, attempt_id, input_tokens, cache_read_tokens, cache_write_tokens } = row;
      if (!isTime(at)) { malformed++; continue; }
      const inWindow = at > since && (!until || at <= until);
      if (row.badShape) {
        if (inWindow) malformed++;
        continue;
      }
      if (provider !== P.ledger || (P.key && key_label !== P.key)) continue;
      if (attempt_id) {
        if (seen.has(attempt_id)) continue;
        seen.add(attempt_id);
      }
      if (!inWindow) continue;
      n++;
      // OpenAI's input count holds its cached and written tokens, so they cannot exceed it; Claude's does not.
      if (row.badTokens || (P.cacheInInput && cache_read_tokens + cache_write_tokens > input_tokens)) { malformed++; continue; }
      const c = P.price(row);
      if (c === null || !Number.isFinite(c)) unpriced++; else usd += c;
      if (P.batch?.(row)) batch++;
    }
    if (malformed) return { error: `${malformed} malformed ledger row(s) (an untrusted time, or a bad row after the reading); repair them by hand` };
    return { usd, unpriced, batch, rows: n };
  }

  function parse(args) {
    const [cmd, ...rest] = args;
    const o = { cmd };
    const options = ['--source', '--at', '--cause', '--job'];
    if (cmd === 'reserve') options.push('--below-floor-authority');
    if (rest[0] !== undefined && !rest[0].startsWith('--')) o.amount = rest.shift();
    for (let i = 0; i < rest.length; i += 2) {
      if (!options.includes(rest[i]) || rest[i + 1] === undefined || o[rest[i].slice(2)] !== undefined) die(`unknown, repeated or valueless option ${rest[i]}`);
      o[rest[i].slice(2)] = rest[i + 1];
    }
    return o;
  }
  // A reading takes at most 2 decimals (the precision it is stored at); an estimate at most 4.
  const amount = (o, form = DOLLARS) => {
    if (!(o.amount && form.test(o.amount))) die(`USD must be a non-negative number with at most 7 whole digits and ${form === READING ? 2 : 4} decimals`);
    return Number(o.amount);
  };
  const when = (o) => {
    const at = o.at ? new Date(o.at) : new Date();
    if (Number.isNaN(at.getTime())) die('--at is not a date');
    if (at.getTime() > Date.now()) die('--at is in the future');
    return at.toISOString();
  };
  // Every write (and the read it depends on) happens under one lock folder next to the readings file.
  function locked(fn) {
    const lock = `${FILE}.lock`;
    for (let waited = 0; ; waited += 50) {
      try { mkdirSync(lock); break; } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (waited >= 10_000) die(`${lock} has been held for 10 s; remove it if no balance command runs`);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    try { return fn(); } finally { rmSync(lock, { recursive: true, force: true }); }
  }
  function addReading(at, usd, source, state, note = '') {
    if (!existsSync(FILE)) writeFileSync(FILE, `${READ_HEADER}\n`);
    appendFileSync(FILE, `${at}\t${usd.toFixed(2)}\t${source}\t${state}\t${clean(note)}\n`);
  }
  // Only a judged count has a floor (the Claude count never reaches the floor checks).
  const belowFloor = (leftUnits) => leftUnits < units(FLOOR);
  // The count now: { last, usd, unpriced, rows, held, left, usable, why }.
  function count() {
    const last = readings().at(-1);
    if (!last) return { usable: false, why: 'no reading: record one with checkpoint' };
    const s = spent(last.at);
    if (s.error) return { last, usable: false, why: s.error };
    if (!P.judged) {
      const left = (units(last.usd) - spendUnits(s.usd)) / 1e4;
      return { last, ...s, res: [], held: 0, left, leftUnits: units(left), usable: true, why: '' };
    }
    const res = reservations();
    const held = res.reduce((a, r) => a + units(r.usd), 0) / 1e4;
    const leftUnits = units(last.usd) - spendUnits(s.usd) - units(held);
    const left = leftUnits / 1e4;
    const readingError = USABLE.has(last.state) ? '' : last.state === 'blocked'
      ? `blocked: the reading at ${last.at} was more than $${MISMATCH} below the count; find the cause, then checkpoint USD --source page|user --cause TEXT`
      : 'unverified: compare a second reading with verify';
    const pricingError = s.unpriced ? `${s.unpriced} unpriced ${P.name} row(s): once the billing page shows their charge, checkpoint USD --source page --cause TEXT` : '';
    const why = readingError || pricingError || (belowFloor(leftUnits) ? `the count is below the $${FLOOR} floor` : '');
    const usableWithAuthority = !pricingError && (!readingError || last.state === 'initial');
    return { last, ...s, res, held, left, leftUnits, usable: !why, why, usableWithAuthority };
  }
  function print(c) {
    const state = c.last && !P.judged && c.last.state === 'ok' ? 'ok (from before the count was unjudged)' : c.last?.state;
    if (c.last) console.log(`reading\t${c.last.at}\t$${c.last.usd.toFixed(2)}\t${c.last.source}\t${state}`);
    if (c.rows !== undefined) console.log(`spent since\t$${c.usd.toFixed(4)}\t${c.rows} row(s)${c.unpriced ? `, ${c.unpriced} unpriced` : ''}${c.batch ? `, ${c.batch} batch` : ''}`);
    for (const r of c.res ?? []) {
      const authority = r.belowFloorAuthority === undefined ? '' : `\tbelow-floor authority: ${JSON.stringify(r.belowFloorAuthority)}`;
      console.log(`reserved\t${r.job}\t$${r.usd.toFixed(4)}\tsince ${r.at}${authority}`);
    }
    if (c.left !== undefined) console.log(`count\t$${c.left.toFixed(4)}\t${FLOOR === null ? 'no floor' : `floor $${FLOOR}`}`);
    if (!P.judged) console.log(c.usable ? `not judged\tunpriced rows and batches that ran but are not collected yet are not in the count` : `NO COUNT\t${c.why}`);
    else console.log(c.usable ? 'usable' : `NOT USABLE\t${c.why}`);
  }

  function main() {
    const o = parse(argv);
    if (o.cmd === 'checkpoint') {
      const usd = amount(o, READING);
      if (!['page', 'user'].includes(o.source)) die('--source is page or user');
      const at = when(o);
      locked(() => {
        const last = readings().at(-1);
        // After the first reading a checkpoint only replaces a count that verify cannot move on: a blocked one, or
        // one holding an unpriced row (its charge is read on the billing page). It clears a blocked or verified
        // count; an unverified one stays unverified (a fresh first reading).
        // The Claude count is not judged, so only its first reading is a checkpoint.
        if (last && !P.judged) die('a reading exists; record a new one with verify');
        if (last && last.state !== 'blocked' && !(spent(last.at).unpriced > 0)) die('a reading exists; compare a new one with verify');
        if (last && !o.cause) die('give the cause you found (or the charge the billing page showed) with --cause');
        if (last && !(at > last.at)) die(`the reading must be newer than ${last.at}`);
        const state = !last || last.state === 'initial' ? 'initial' : 'cleared';
        addReading(at, usd, o.source, state, o.cause);
        console.log(`reading\t${at}\t$${usd.toFixed(2)}\t${o.source}\t${state}`);
      });
    } else if (o.cmd === 'verify') {
      const usd = amount(o, READING);
      if (!['page', 'user'].includes(o.source)) die('--source is page or user');
      if (o.cause) die('--cause belongs to checkpoint');
      const at = when(o);
      locked(() => {
        const last = readings().at(-1);
        if (!last) die('no reading yet; record the first with checkpoint');
        if (P.judged && last.state === 'blocked') die('the count is blocked; find the cause, then checkpoint USD --source page|user --cause TEXT');
        if (!(at > last.at)) die(`the reading must be newer than ${last.at}`);
        // The count at the reading's own time: rows booked after it belong to the new count.
        const s = spent(last.at, at);
        if (s.error) die(s.error, 4);
        if (s.unpriced && P.judged) die(`${s.unpriced} unpriced ${P.name} row(s) between the readings; the difference cannot be measured: once the billing page shows their charge, checkpoint USD --source page --cause TEXT`, 4);
        const expectUnits = units(last.usd) - spendUnits(s.usd), diffUnits = units(usd) - expectUnits;
        const expect = expectUnits / 1e4, diff = diffUnits / 1e4;
        const state = !P.judged ? 'measured' : diffUnits >= -units(MISMATCH) ? 'ok' : 'blocked';
        const extra = P.judged ? '' : `; ${s.unpriced} unpriced and ${s.batch} batch row(s) in the interval`;
        addReading(at, usd, o.source, state, `count ${expect.toFixed(2)}, difference ${diff.toFixed(2)}${extra}`);
        console.log(`count at ${at}\t$${expect.toFixed(2)}\treading\t$${usd.toFixed(2)}\tdifference\t${diff >= 0 ? '+' : ''}${diff.toFixed(2)}\t${state}${extra}`);
      });
      const c = count(); print(c);
    } else if (o.cmd === 'show') {
      if (o.amount !== undefined || Object.keys(o).length > 1) die('show takes no argument');
      const c = count(); print(c);
      if (!c.usable) process.exitCode = 4;
    } else if ((o.cmd === 'reserve' || o.cmd === 'release') && !P.judged) {
      die(`the ${P.name} count has no floor and no reservations`);
    } else if (o.cmd === 'reserve') {
      // Rounded up to a hundredth of a cent, and admitted and stored at that value.
      const usd = Math.ceil(amount(o) * 1e4 - 1e-9) / 1e4;
      if (!o.job) die('--job names the reservation');
      const belowFloorAuthority = o['below-floor-authority'];
      if (belowFloorAuthority !== undefined && !belowFloorAuthority.trim()) die('--below-floor-authority requires nonempty text');
      locked(() => {
        if (reservations().some((r) => r.job === clean(o.job))) die(`a reservation for ${o.job} is open; release it first`);
        const c = count();
        if (!(belowFloorAuthority ? c.usableWithAuthority : c.usable)) { print(c); die('no reservation made', 4); }
        const afterUnits = c.leftUnits - units(usd);
        const after = afterUnits / 1e4;
        if (afterUnits < (belowFloorAuthority ? 0 : units(FLOOR))) { print(c); die(`NO ROOM\t$${usd.toFixed(4)} would take the count to $${after.toFixed(4)}`, 4); }
        if (!existsSync(RES)) writeFileSync(RES, `${RES_HEADER}\n`);
        appendFileSync(RES, reservationLine({ at: new Date().toISOString(), job: clean(o.job), usd, belowFloorAuthority }));
        console.log(`reserved\t${clean(o.job)}\t$${usd.toFixed(4)}\tcount after it $${after.toFixed(4)}`);
      });
    } else if (o.cmd === 'release') {
      if (o.amount !== undefined || !o.job) die('release takes --job NAME');
      locked(() => {
        readings();
        const res = reservations();
        const keep = res.filter((r) => r.job !== clean(o.job));
        if (keep.length === res.length) die(`no open reservation for ${o.job}`);
        writeFileSync(`${RES}.tmp`, RES_HEADER + '\n' + keep.map(reservationLine).join(''));
        renameSync(`${RES}.tmp`, RES);
        console.log(`released\t${clean(o.job)}`);
      });
    } else die(`usage: node ${P.tool} checkpoint|verify USD --source page|user [--at ISO] [--cause TEXT] | show${P.judged ? ' | reserve USD --job NAME [--below-floor-authority TEXT] | release --job NAME' : ''}`);
  }

  try { main(); } catch (err) {
    if (!(err instanceof Stop)) throw err;
    console.error(err.message);
    process.exitCode = err.code;
  }
}
