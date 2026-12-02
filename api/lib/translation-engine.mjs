// The translation job engine shared by translate.mjs (Markdown) and translate-copy.mjs (app copy modules).
// An adapter supplies what differs: how a job is planned into chunks, the prompts, the local check, how a
// translation is cleaned and where an assembled file is written. Everything else (job state, batches,
// checks, fixes, arbitration, acceptance, cost, the lock) is here, so every job kind behaves the same way.
//
// Commands (JOB is a job folder; it holds every input, output, attempt and check, so any command can be rerun):
//   plan      JOB <adapter options> [--effort medium] [--replace]
//   run       JOB --mode direct|batch [--key A|B] [--only ID,ID] [--limit N] [--effort E] [--takeover]
//   collect   JOB [--wait]
//   receipt   JOB SUBMISSION --retire
//   verify    JOB [--only ID,ID] [--limit N] [--concurrency 4]   gpt-6.2-sol check of translated chunks
//   fix       JOB [--rounds 2] [--only ID,ID]                     Claude corrects chunks the check flagged
//   arbitrate JOB [--only ID,ID] [--rounds 2] [--again]           Fable reads chunks still flagged after the
//             fix rounds and every high-risk chunk; it accepts, replaces or leaves the chunk for the main session
//   accept    JOB ID,ID [--third-read REQUEST_SHA]  a human read the chunk and accepts its current translation
//   check-request JOB ID --out FILE [--purpose check|third-read]  writes what an outside reader reads, with its
//             request_sha (an outside check of the other family, or a Fable subagent's third read)
//   record-check JOB ID FILE --family claude|openai --by WHO   stores that checker's answer to its request
//   status    JOB                    pending, flagged, arbiter-waiting, side-check and unresolved chunks, hints, cost
//   assemble  JOB --out DIR [--allow-flagged] | --in-place
//
// Credit route (`~/Projects/agent-config/claude/policy/role-main-session/reference/subagents-and-models.md` › "API first for bulk text work", user decision 23 Nov 2026): when neither
// Claude key has credit, `run --mode direct` and `fix` produce with OpenAI for the rest of the command. The check
// stays in another model family: a translation OpenAI produced is never sent to the OpenAI check; it waits as
// `side-check` until `record-check` stores a Claude side session's check of that pair, and only a Claude check
// counts for it; a Claude-produced chunk counts only an OpenAI check (`verify`, or a Codex check stored with
// `record-check` when OpenAI has no credit). A batch or its collection, the arbiter, and OpenAI (producing or
// checking) without credit exit 3 with a `note` line naming the next route step; without Anthropic credit a Fable
// subagent gives the third read (high-risk or model-flagged chunk, after its check) on a `check-request
// --purpose third-read` request and `accept --third-read REQUEST_SHA` records it. API_PRODUCER=openai starts the producing steps on OpenAI (to try that path).
//
// State: each chunk's planned input (its source and, when the adapter gives one, its context) has a hash in the
// manifest; the chunk files are checked against it whenever a chunk is sent or its state is read, and every
// translation, check, arbiter answer and acceptance is bound to that input hash and to the translation it read.
// A chunk's translation and all its attempts and fixes live in out/ID.json, written atomically. One writer per
// job: every command holds JOB/.lock while it runs (`collect --wait` only while it reads and stores). A chunk is
// clean when a human or the arbiter accepted its current pair, or (not high-risk) when its current check is ok,
// lists no issue and the local check found no blocking problem. Every paid response is stored in the job first
// and then booked once in the shared ledger by its attempt id (core.mjs); a command books any stored response
// an interrupted earlier command did not. Exit codes: 1 a request failed, a chunk is pending or unresolved, or a
// file was skipped; 2 a usage or state error; 3 no API credit for a step the engine cannot move (the main session
// applies the credit route to it).
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { claudeClient, openaiClient, safeError } from '../keys.mjs';
import {
  CLAUDE_MODEL, FABLE_MODEL, NO_CREDIT_EXIT, NoCreditError, OPENAI_MODEL, acquire, claudeCost, fail, fallbackModel,
  isClaudeNoCredit, isOpenaiNoCredit, ledger, lockJob, openaiCost, parseArgs, positiveInt, readJson, release,
  gitRun, servedModel, sha, withClaudeKey, withPathLock, writeAtomic, writeJson,
} from './core.mjs';

const FORMAT = 2;
const FALLBACK = { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' };

export async function runTranslationCli(adapter) {
  const TOOL = adapter.tool;
  let MANIFEST = null;
  let JOB_NAME = '';
  // A format-2 manifest without `kind` was planned by translate.mjs before the engine existed.
  const kindOf = (m) => m.kind ?? 'markdown';
  const isManifest = (m) => !!m && Array.isArray(m.files) && Array.isArray(m.chunks);

  function loadJob(job) {
    MANIFEST = readJson(join(job, 'manifest.json'));
    if (!isManifest(MANIFEST)) throw new Error(`no translation plan in ${job}; run plan first`);
    if (MANIFEST.format !== FORMAT) throw new Error(`${job} was planned by an earlier ${TOOL} and is kept as evidence only; plan a new job`);
    if (kindOf(MANIFEST) !== adapter.kind) throw new Error(`${job} is a ${kindOf(MANIFEST)} job; use its own tool`);
    return MANIFEST;
  }
  const chunkOf = (id) => MANIFEST.chunks.find((c) => c.id === id);
  // The planned input hash: the source hash, or for a chunk with context the hash of both (a Markdown chunk has
  // no context, so its input hash is its source hash, as in jobs planned before the engine).
  const plannedIn = (id) => { const c = chunkOf(id); return c.context_sha ? sha(`${c.sha256}\n${c.context_sha}`) : c.sha256; };
  function chunkSrc(job, id) {
    const src = readFileSync(join(job, 'chunks', `${id}.${adapter.chunkExt}`), 'utf8');
    if (sha(src) !== chunkOf(id).sha256) throw new Error(`chunk ${id} differs from the planned source; replan the job`);
    return src;
  }
  function chunkCtx(job, id) {
    const c = chunkOf(id);
    const p = join(job, 'chunks', `${id}.context`);
    if (!c.context_sha) { if (existsSync(p)) throw new Error(`chunk ${id} has a context file the plan does not have; replan the job`); return null; }
    const ctx = readFileSync(p, 'utf8');
    if (sha(ctx) !== c.context_sha) throw new Error(`chunk ${id} context differs from the plan; replan the job`);
    return ctx;
  }
  const metaPath = (job, id) => join(job, 'out', `${id}.json`);
  const outMeta = (job, id) => readJson(metaPath(job, id), { text: null, attempts: [], fixes: [] });
  // meta.src_sha holds the input hash the translation was made from.
  function currentOut(job, id) {
    const meta = outMeta(job, id);
    if (typeof meta.text !== 'string' || sha(meta.text) !== meta.out_sha || meta.src_sha !== plannedIn(id)) return null;
    return meta.text;
  }
  const isDone = (job, id) => currentOut(job, id) !== null;
  const checkLog = (job, id) => readJson(join(job, 'verify', `${id}.log.json`), null);
  // Who produced the chunk's current translation: `openai` on the credit route, otherwise Claude (a record made
  // before the credit route has no `out_by`). A check counts only when its model family differs from the
  // producer's: `verify` makes `openai` checks, `record-check` stores a check made outside the engine in the other
  // family (a record made before the credit route has no `family` and is an OpenAI check).
  const byOpenai = (job, id) => outMeta(job, id).out_by === 'openai';
  const checkFamily = (job, id) => (byOpenai(job, id) ? 'claude' : 'openai');
  // The current check is the latest one with a verdict on the chunk's current pair (input and translation) in the
  // family that may check it; a check of another pair never counts, so a translation that returns to an earlier
  // pair keeps that pair's check.
  const currentCheck = (job, id) => {
    const out = currentOut(job, id);
    if (out === null) return null;
    const want = checkFamily(job, id), pair = `${plannedIn(id)} ${sha(out)}`;
    return (checkLog(job, id) ?? []).filter((x) => x.verdict && (x.family ?? 'openai') === want && `${x.src_sha} ${x.out_sha}` === pair).at(-1) ?? null;
  };
  const arbiterLog = (job, id) => readJson(join(job, 'verify', `${id}.arbiter.json`), []);
  // The arbiter's latest answer about this input and this translation (null when it was not asked about this
  // pair). `read` is true when Fable itself answered in full with a schema-valid decision: only such an answer
  // counts as the third read; a refusal, a cut-off reply or another model's reply leaves the chunk to the arbiter.
  const arbiterOn = (job, id, outSha) => arbiterLog(job, id).filter((x) => x.in_sha === plannedIn(id) && x.out_sha === outSha).at(-1) ?? null;
  const arbiterRead = (job, id, outSha) => arbiterOn(job, id, outSha)?.read === true;
  // The arbiter's accepted text: an answer whose result is this translation.
  const arbiterAccepted = (job, id, outSha) => arbiterLog(job, id).some((x) => x.valid && x.in_sha === plannedIn(id) && x.result_sha === outSha);
  // A valid replacement the arbiter gave for this translation that the job has not applied yet (interrupted).
  const pendingReplacement = (job, id, outSha) => { const x = arbiterOn(job, id, outSha); return x?.valid && x.answer.decision === 'replace' && x.result_sha !== outSha ? x : null; };
  // A chunk waits for the third read (Fable) when the arbiter has not read its current pair and it is high-risk
  // or its current check has a model issue. A stored blocking local finding alone does not count: `accept` runs
  // the local check itself and refuses a blocking one.
  const modelFlagged = (v) => Boolean(v && (v.verdict !== 'ok' || v.issues.length));
  const waitsForThird = (job, id, outSha) => !arbiterRead(job, id, outSha) && (chunkOf(id).high_risk || modelFlagged(currentCheck(job, id)));
  // The human acceptance file holds "<input_sha> <out_sha> human local-ok [third-read]": `accept` writes it only
  // after the local check passed on that pair, so the acceptance carries its own local result. An older file
  // without `local-ok` counts only for an adapter whose local check never blocks (Markdown). For a chunk that
  // waits for the third read it counts only with `third-read` (a Fable subagent read that pair).
  function humanAccepted(job, id, out) {
    const p = join(job, 'verify', `${id}.accepted`);
    if (!existsSync(p)) return false;
    const [s, o, by, local, third] = readFileSync(p, 'utf8').trim().split(' ');
    return s === plannedIn(id) && o === sha(out) && (by ?? 'human') === 'human' && (local === 'local-ok' || adapter.localNeverBlocks === true)
      && (third === 'third-read' || !waitsForThird(job, id, o));
  }
  // not-done | clean | flagged | unchecked | side-check (OpenAI produced it and no side-session check of this pair
  // is stored) | arbiter (waits for the arbiter) | unresolved (the arbiter read this pair and did not settle it:
  // the main session reads it). Reading the state checks the chunk files.
  function cleanState(job, id) {
    chunkSrc(job, id);
    chunkCtx(job, id);
    const out = currentOut(job, id);
    if (out === null) return 'not-done';
    const outSha = sha(out);
    if (pendingReplacement(job, id, outSha)) return 'arbiter';
    if (arbiterAccepted(job, id, outSha) || humanAccepted(job, id, out)) return 'clean';
    const v = currentCheck(job, id);
    if (!v || `${v.src_sha} ${v.out_sha}` !== `${plannedIn(id)} ${outSha}`) return byOpenai(job, id) ? 'side-check' : 'unchecked';
    const flagged = v.verdict !== 'ok' || v.issues.length || v.blocking?.length;
    if (!flagged && !chunkOf(id).high_risk) return 'clean';
    if (arbiterRead(job, id, outSha)) return 'unresolved';
    if (arbiterOn(job, id, outSha)) return 'arbiter';
    return flagged ? 'flagged' : 'arbiter';
  }
  function selectChunks(opts, pred) {
    let ids = MANIFEST.chunks.map((c) => c.id);
    if (opts.only) { const only = new Set(opts.only.split(',')); ids = ids.filter((id) => only.has(id)); }
    ids = ids.filter(pred);
    if (opts.limit) ids = ids.slice(0, positiveInt(opts.limit, 'limit'));
    return ids;
  }

  function buildParams(job, id, src, effort) {
    return {
      model: CLAUDE_MODEL,
      max_tokens: adapter.maxTokens ?? 32000,
      output_config: { effort: effort || MANIFEST.effort },
      system: [{ type: 'text', text: adapter.systemPrompt(MANIFEST), cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: adapter.userContent(src, chunkCtx(job, id), MANIFEST) }],
    };
  }
  const textOf = (message) => message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const usableText = (src, message) => message.stop_reason === 'end_turn' && (textOf(message).trim() !== '' || src.trim() === '');
  const attemptOf = (message, mode, id, apiKey) => ({ id: id ?? randomUUID(), provider: 'anthropic', api_key: apiKey, mode, model: servedModel(message), fallback: fallbackModel(message), stop_reason: message.stop_reason, stop_category: message.stop_details?.category ?? null, usage: message.usage, at: new Date().toISOString() });

  // A producing step (translate or fix): Claude on the given key, the other key when it has no credit, then OpenAI
  // for the rest of the command when neither has (credit route). Returns { attempt, text, key }: text is null when
  // the answer is not a usable translation. OpenAI without credit stops the command (exit 3).
  // A translation is usable only when it is still non-empty after the adapter's cleanup (for a non-empty source);
  // a paid answer that is not keeps its attempt record (booked) with stop_reason `empty_after_cleanup`.
  const usableOut = (src, raw) => (raw !== null && (adapter.cleanOutput(src, raw).trim() !== '' || src.trim() === '') ? raw : null);
  const settle = (attempt, src, raw) => { const text = usableOut(src, raw); if (raw !== null && text === null) attempt.stop_reason = 'empty_after_cleanup'; return text; };
  const forcedOpenai = process.env.API_PRODUCER === 'openai';
  let producer = forcedOpenai ? 'openai' : 'anthropic';
  async function produce(params, src, mode, key) {
    if (producer === 'anthropic') {
      try {
        const { value: message, key: used } = await withClaudeKey(key, (client) => client.beta.messages.stream({ ...params, ...FALLBACK }).finalMessage());
        const attempt = attemptOf(message, mode, null, used);
        return { attempt, text: settle(attempt, src, usableText(src, message) ? textOf(message) : null), key: used };
      } catch (err) {
        if (!(err instanceof NoCreditError)) throw err;
        producer = 'openai';
        console.log(`note\tno Claude credit on either key; producing with ${OPENAI_MODEL} for the rest of this command (credit route); its chunks wait for a Claude side session's check (record-check)`);
      }
    }
    let res;
    try {
      res = await openaiClient().responses.create({
        model: OPENAI_MODEL, store: false, max_output_tokens: params.max_tokens,
        reasoning: { effort: ['low', 'medium', 'high'].includes(params.output_config.effort) ? params.output_config.effort : 'high' },
        input: [{ role: 'developer', content: params.system[0].text }, { role: 'user', content: params.messages[0].content }],
      });
    } catch (err) {
      if (!isOpenaiNoCredit(err)) throw err;
      const step = mode === 'fix' ? 'fix' : 'translation';
      console.log(`note\tno OpenAI credit for the ${step}; each remaining ${step} step goes to a one-turn Claude subagent, a step with a review round to a Claude side session (credit route)`);
      throw new NoCreditError(forcedOpenai ? 'openai; Claude was not tried (API_PRODUCER=openai)' : 'neither Claude key nor OpenAI');
    }
    const done = res.status === 'completed';
    const attempt = { id: randomUUID(), provider: 'openai', api_key: null, mode, model: res.model ?? OPENAI_MODEL, fallback: null, stop_reason: done ? 'end_turn' : (res.incomplete_details?.reason ?? res.status), stop_category: null, usage: res.usage, at: new Date().toISOString() };
    const out = res.output_text ?? '';
    return { attempt, text: settle(attempt, src, done && (out.trim() !== '' || src.trim() === '') ? out : null), key };
  }
  const usageLine = (a) => (a.provider === 'openai'
    ? `in=${a.usage?.input_tokens} cached=${a.usage?.input_tokens_details?.cached_tokens ?? 0} out=${a.usage?.output_tokens}`
    : `in=${a.usage?.input_tokens} cr=${a.usage?.cache_read_input_tokens} cw=${a.usage?.cache_creation_input_tokens} out=${a.usage?.output_tokens}`);
  // The cost of a paid translate or fix record, by its provider.
  const producedUsd = (r, batch) => (r.provider === 'openai' ? openaiCost(r.usage, r.model) : claudeUsd(r, batch));
  const runLocalCheck = (src, out, ctx) => {
    try { return adapter.localCheck(src, out, ctx, MANIFEST); }
    catch (err) { return { hints: [], blocking: [`the local check failed: ${err.message}`], failed: err.message }; }
  };

  // ---------- cost ledger ----------
  // Every paid record of a chunk (attempt, fix, check, arbiter answer) carries an id and its usage; booking walks
  // them and writes what the ledger does not have yet. A ledger error never loses a stored response.
  const claudeUsd = (r, batch) => claudeCost(r.usage, r.model, batch, r.fallback);
  // A record stored before the engine has no `id`: a batch result carries its stable identity in `key`; a direct
  // attempt, a fix or a check (key null) gets one from its own content, which never changes once stored.
  // `where` is the record's place (the plan's id, chunk, kind, position in its append-only list), so two
  // equal records, in one job or in two plans over the same source, are separate occurrences and a replay gives each
  // the same id.
  const attemptId = (a, where = null) => a.id ?? a.key ?? (a.usage && where ? `legacy-${sha(JSON.stringify([where, a])).slice(0, 24)}` : null);
  // A plan made before plan ids gets one on first booking, kept in JOB/plan-id: the complete id is written to a
  // temporary file and published with an exclusive hard link, so the file is never seen partly written and two
  // commands cannot publish two ids; every later command and a moved job folder read the same id. A file that does
  // not hold a valid id stops the command (state error) rather than booking under it.
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function legacyPlanId(job) {
    const p = join(job, 'plan-id');
    if (!existsSync(p)) {
      const tmp = `${p}.${process.pid}.tmp`;
      writeFileSync(tmp, `${randomUUID()}\n`);
      try { linkSync(tmp, p); } catch (err) { if (err.code !== 'EEXIST') throw err; } finally { rmSync(tmp, { force: true }); }
    }
    const id = readFileSync(p, 'utf8').trim();
    if (!UUID.test(id)) throw new Error(`${p} does not hold a valid plan id; check the job and remove the file`);
    return id;
  }
  function rowsOf(job, id) {
    const rows = [];
    const plan = MANIFEST.plan_id ?? legacyPlanId(job);
    const meta = outMeta(job, id);
    meta.attempts.forEach((a, i) => { if (a.usage) rows.push({ attempt: attemptId(a, `${plan}:${id}:attempt:${i}`), step: 'translate', provider: a.provider ?? 'anthropic', model: a.model, mode: a.mode, key: a.api_key, usage: a.usage, usd: producedUsd(a, a.mode === 'batch') }); });
    meta.fixes.forEach((f, i) => { if (f.usage && f.mode === 'fix') rows.push({ attempt: attemptId(f, `${plan}:${id}:fix:${i}`), step: 'fix', provider: f.provider ?? 'anthropic', model: f.model, mode: 'direct', key: f.api_key, usage: f.usage, usd: producedUsd(f, false) }); });
    (checkLog(job, id) ?? []).forEach((x, i) => { if (x.usage) rows.push({ attempt: attemptId(x, `${plan}:${id}:check:${i}`), step: 'verify', provider: 'openai', model: x.model ?? OPENAI_MODEL, usage: x.usage, usd: openaiCost(x.usage, x.model ?? OPENAI_MODEL) }); });
    for (const x of arbiterLog(job, id)) if (x.usage && x.id) rows.push({ attempt: x.id, step: 'arbitrate', provider: 'anthropic', model: x.model, mode: 'direct', key: x.api_key, usage: x.usage, usd: claudeUsd(x, false) });
    return rows.map((r) => ({ tool: TOOL, job: JOB_NAME, item: id, ...r }));
  }
  // A state error in the job (an invalid plan id) stops the command; only a ledger write error is a warning.
  function bookChunk(job, id) {
    const rows = rowsOf(job, id);
    try { ledger(rows); }
    catch (err) { console.error(`warning\tcost ledger not written (${err.message}); the next command on this job books it`); }
  }
  const bookAll = (job) => { for (const { id } of MANIFEST.chunks) bookChunk(job, id); };

  // Records one paid attempt once (by id) and returns whether this attempt produced the chunk's translation.
  // A finished translation is stored only when the chunk has none, so a late batch result never replaces one.
  function recordAttempt(job, id, src, attempt, text) {
    const meta = outMeta(job, id);
    if (attempt.id && meta.attempts.some((a) => attemptId(a) === attempt.id)) return false;
    meta.attempts.push(attempt);
    let won = false;
    if (text !== null && !isDone(job, id)) {
      meta.text = adapter.cleanOutput(src, text);
      meta.src_sha = plannedIn(id);
      meta.out_sha = sha(meta.text);
      meta.out_by = attempt.provider ?? 'anthropic';
      won = true;
    }
    writeJson(metaPath(job, id), meta);
    bookChunk(job, id);
    return won;
  }
  const batchesPath = (job) => join(job, 'batches.json');
  const updateBatches = (job, fn) => { const b = readJson(batchesPath(job), []); const r = fn(b); writeJson(batchesPath(job), b); return r; };

  // ---------- commands ----------
  async function cmdPlan(job, opts) {
    const planned = await adapter.plan(opts);
    if (planned.files.length === 0) { for (const line of planned.notes ?? []) console.log(line); console.log('nothing to translate; no job written'); return; }
    if (existsSync(join(job, 'manifest.json'))) {
      if (!opts.replace) throw new Error(`${job} already has a plan; use a new job folder or --replace`);
      const old = readJson(join(job, 'manifest.json'));
      if (!isManifest(old) || old.format !== FORMAT) throw new Error(`${job}/manifest.json is not a plan of this version; use a new job folder`);
      if (kindOf(old) !== adapter.kind) throw new Error(`${job} is a ${kindOf(old)} job; ${TOOL} does not replace it`);
      if (readJson(batchesPath(job), []).some((b) => !b.collected && !b.retired)) throw new Error(`${job} has an open or unresolved batch; collect it or settle it with \`receipt\` before --replace`);
      // The job is the ledger's replay source: book every paid record it holds before it is removed (a ledger
      // error stops the replace and keeps the job).
      MANIFEST = old;
      ledger(old.chunks.flatMap((c) => rowsOf(job, c.id)));
      MANIFEST = null;
      for (const entry of ['manifest.json', 'batches.json', 'chunks', 'out', 'verify', 'plan-id']) rmSync(join(job, entry), { recursive: true, force: true });
    }
    const manifest = { format: FORMAT, kind: adapter.kind, plan_id: randomUUID(), created: new Date().toISOString(), effort: opts.effort || 'medium', ...planned.meta, files: planned.files, chunks: [] };
    const perFile = new Map();
    for (const c of planned.chunks) {
      const fileId = sha(c.file).slice(0, 10);
      const index = perFile.get(c.file) ?? 0;
      perFile.set(c.file, index + 1);
      const id = `${fileId}-${String(index).padStart(3, '0')}`;
      writeAtomic(join(job, 'chunks', `${id}.${adapter.chunkExt}`), c.text);
      const entry = { id, file: c.file, index, chars: c.text.length, sha256: sha(c.text) };
      if (c.context) { writeAtomic(join(job, 'chunks', `${id}.context`), c.context); entry.context_sha = sha(c.context); }
      if (c.high_risk) entry.high_risk = true;
      manifest.chunks.push(entry);
    }
    writeJson(join(job, 'manifest.json'), manifest);
    for (const line of planned.notes ?? []) console.log(line);
    console.log(`planned ${manifest.files.length} files, ${manifest.chunks.length} chunks${manifest.chunks.some((c) => c.high_risk) ? `, ${manifest.chunks.filter((c) => c.high_risk).length} high-risk` : ''}`);
  }

  // Batch records: { submission, id, key, chunk_ids, inputs, submitted_at, collected, unresolved, retired }.
  // `inputs` maps each chunk to the input hash it was sent with. A record is written before the remote create,
  // which is sent once (no SDK retry, since a retried create can make a second paid batch). A create the API
  // rejected (invalid, unauthorised or unbillable) removes the record; any other failure, or an interruption,
  // keeps it without an id because the batch may exist remotely. Its chunks are then held until
  // `receipt --retire` gives the record up (cancel the batch in the Console first if it exists).
  const REJECTED = new Set([400, 401, 402, 403, 404, 413, 422]);
  const untranslated = (job, ids) => ids.filter((id) => !isDone(job, id)).length;
  const heldLine = (job, b) => `held\tsubmission ${b.submission} of ${b.submitted_at} has no known batch id; ${untranslated(job, b.chunk_ids)} of its ${b.chunk_ids.length} chunks still need a translation; cancel the batch in the Console if one was created then, and run \`receipt JOB ${b.submission} --retire\``;
  const sameRecord = (b) => (x) => x.submission === b.submission;
  function heldIds(job) {
    const batches = readJson(batchesPath(job), []);
    for (const b of batches.filter((x) => !x.id && !x.retired)) console.log(heldLine(job, b));
    return new Set(batches.filter((b) => !b.collected && !b.retired).flatMap((b) => b.chunk_ids));
  }

  async function submitBatch(job, ids, key, opts) {
    const record = { submission: randomUUID(), id: null, key, chunk_ids: ids, inputs: Object.fromEntries(ids.map((id) => [id, plannedIn(id)])), submitted_at: new Date().toISOString(), collected: false };
    const requests = ids.map((id) => ({ custom_id: id, params: buildParams(job, id, chunkSrc(job, id), opts.effort) }));
    updateBatches(job, (b) => b.push(record));
    const mine = (x) => x.submission === record.submission;
    try {
      const batch = await claudeClient(key).messages.batches.create({ requests }, { maxRetries: 0 });
      updateBatches(job, (b) => { b.find(mine).id = batch.id; });
      console.log(`batch ${batch.id} submitted with ${ids.length} chunks (key ${key})`);
      return 'ok';
    } catch (err) {
      const noCredit = isClaudeNoCredit(err);
      const rejected = noCredit || REJECTED.has(err?.status);
      updateBatches(job, (b) => {
        const i = b.findIndex(mine);
        if (rejected) b.splice(i, 1); else b[i].unresolved = safeError(err);
      });
      if (noCredit) { console.log(`key ${key}: no API credit (${safeError(err)})`); return 'no-credit'; }
      fail(`batch\t${rejected ? 'rejected' : `unknown outcome; record ${record.submission} kept, settle it with receipt`}\t${safeError(err)}`);
      return 'failed';
    }
  }

  async function cmdRun(job, opts) {
    loadJob(job);
    bookAll(job);
    if (opts.takeover && opts.mode !== 'direct') throw new Error('--takeover is for --mode direct only');
    const inFlight = opts.takeover ? new Set() : heldIds(job);
    const ids = selectChunks(opts, (id) => !isDone(job, id) && !inFlight.has(id));
    if (ids.length === 0) {
      const held = MANIFEST.chunks.filter((c) => inFlight.has(c.id) && !isDone(job, c.id)).length;
      held ? fail(`nothing to send; ${held} chunks wait in a batch or an unsettled submission`) : console.log('nothing pending');
      return;
    }
    if (opts.mode === 'batch') {
      const first = opts.key || 'A';
      for (const key of first === 'B' ? ['B', 'A'] : ['A', 'B']) {
        const r = await submitBatch(job, ids, key, opts);
        if (r !== 'no-credit') return;
      }
      console.log('note\ta batch has no OpenAI route; run --mode direct to produce with OpenAI (credit route)');
      throw new NoCreditError('anthropic');
    }
    if (opts.mode !== 'direct') throw new Error('--mode direct|batch');
    let key = opts.key || 'A';
    for (const id of ids) {
      const src = chunkSrc(job, id);
      try {
        const p = await produce(buildParams(job, id, src, opts.effort), src, 'direct', key);
        key = p.key;
        const usable = p.text !== null;
        const won = recordAttempt(job, id, src, p.attempt, p.text);
        const line = `${id}\t${usable ? 'translated' : p.attempt.stop_reason}${usable && !won ? ' (another attempt won)' : ''}\t${p.attempt.model}\t${usageLine(p.attempt)}`;
        usable ? console.log(line) : fail(line);
      } catch (err) {
        if (err instanceof NoCreditError) throw err;
        recordAttempt(job, id, null, { id: null, mode: 'direct', stop_reason: 'request_error', error: safeError(err), at: new Date().toISOString() }, null);
        fail(`${id}\terror\t${safeError(err)}`);
      }
    }
  }

  function cmdReceipt(job, opts) {
    loadJob(job);
    const submission = opts._[0];
    if (!submission || !opts.retire) throw new Error('receipt JOB SUBMISSION --retire');
    updateBatches(job, (all) => {
      const b = all.find((x) => x.submission === submission);
      if (!b) throw new Error(`no batch record ${submission}`);
      if (b.collected) throw new Error(`record ${submission} is already collected`);
      b.retired = true;
    });
    const b = readJson(batchesPath(job), []).find((x) => x.submission === submission);
    console.log(`${submission}\tretired; ${untranslated(job, b.chunk_ids)} of its ${b.chunk_ids.length} chunks still need a translation`);
  }

  // A provider error while reading a batch is retried on the next poll, except 401/403/404 and no credit, which
  // no retry fixes (the batch is kept; collect again later or give the record up with `receipt --retire`).
  // Results are read whole first, then stored, so a local error while storing stops the command (exit 2)
  // instead of being polled again. A result whose request failed for lack of credit leaves its chunk pending,
  // keeps every other result and makes the command exit 3 (also when another attempt already gave the chunk a
  // translation: the key still has no credit).
  const TERMINAL = new Set([401, 403, 404]);
  async function collectOnce(job) {
    let open = 0, held = 0, unbilledAll = 0;
    for (const b of readJson(batchesPath(job), []).filter((x) => !x.id && !x.collected && !x.retired)) fail(heldLine(job, b));
    for (const b of readJson(batchesPath(job), []).filter((x) => x.id && !x.collected && !x.retired)) {
      const client = claudeClient(b.key);
      let info, results = [];
      try {
        info = await client.messages.batches.retrieve(b.id);
        if (info.processing_status !== 'ended') {
          open++;
          console.log(`${b.id}\t${info.processing_status}\t${JSON.stringify(info.request_counts)}`);
          continue;
        }
        for await (const r of await client.messages.batches.results(b.id)) results.push(r);
      } catch (err) {
        if (isClaudeNoCredit(err)) {
          held++;
          console.log(`${b.id}\tkey ${b.key}: no API credit while reading; the batch is kept, collect again later or give it up with \`receipt JOB ${b.submission} --retire\`\t${safeError(err)}`);
        } else if (info?.archived_at) {
          updateBatches(job, (all) => { const x = all.find(sameRecord(b)); x.collected = true; x.lost = true; });
          fail(`${b.id}\tresults archived; ${untranslated(job, b.chunk_ids)} of its ${b.chunk_ids.length} chunks still need a translation`);
        } else if (TERMINAL.has(err?.status)) {
          fail(`${b.id}\tread failed for good; check the key and id, then give it up with \`receipt JOB ${b.submission} --retire\`\t${safeError(err)}`);
        } else {
          fail(`${b.id}\tread error, retried on the next collect\t${safeError(err)}`);
          open++;
        }
        continue;
      }
      const received = new Set();
      let won = 0, other = 0, unbilled = 0;
      const resultId = (id) => `batch:${b.id}:${id}`;
      for (const r of results) {
        if (!b.chunk_ids.includes(r.custom_id) || received.has(r.custom_id)) continue;
        received.add(r.custom_id);
        const id = r.custom_id;
        const src = chunkSrc(job, id);
        const sentWith = b.inputs?.[id] ?? plannedIn(id);
        const errType = r.result.error?.error?.type ?? r.result.error?.type ?? null;
        if (r.result.error && isClaudeNoCredit(r.result.error)) unbilled++;
        const attempt = r.result.type === 'succeeded'
          ? attemptOf(r.result.message, 'batch', resultId(id), b.key)
          : { id: resultId(id), mode: 'batch', stop_reason: `batch_${r.result.type}`, error: errType, at: new Date().toISOString() };
        const raw = r.result.type === 'succeeded' && sentWith === plannedIn(id) && usableText(src, r.result.message) ? textOf(r.result.message) : null;
        if (r.result.type === 'succeeded' && sentWith !== plannedIn(id)) attempt.stop_reason = 'batch_input_changed';
        recordAttempt(job, id, src, attempt, settle(attempt, src, raw)) ? won++ : other++;
      }
      const missing = b.chunk_ids.filter((id) => !received.has(id));
      for (const id of missing) recordAttempt(job, id, null, { id: resultId(id), mode: 'batch', stop_reason: 'batch_result_missing', at: new Date().toISOString() }, null);
      updateBatches(job, (all) => { const x = all.find(sameRecord(b)); x.collected = true; x.ended_at = info.ended_at; });
      const pending = b.chunk_ids.filter((id) => !isDone(job, id)).length;
      unbilledAll += unbilled;
      const line = `${b.id}\tcollected\ttranslations stored=${won} not stored=${other} missing=${missing.length} no credit=${unbilled} still pending=${pending}`;
      pending ? fail(line) : console.log(line);
    }
    return { open, noCredit: held > 0 || unbilledAll > 0, held, unbilled: unbilledAll };
  }

  async function cmdCollect(job, opts) {
    loadJob(job);
    // A batch kept because it could not be read: its chunks stay held, so plain `run --mode direct` skips them.
    // A result that failed for lack of credit comes from a collected batch: its chunks are free for direct mode.
    const noCreditStop = (r) => {
      if (r.held) console.log('note\ta batch could not be read for lack of Claude credit and is kept: collect it again when a key has credit, or produce its pending chunks now with `run JOB --mode direct --takeover` (credit route: the other key, then OpenAI) and give the batch up with `receipt JOB SUBMISSION --retire`');
      if (r.unbilled) console.log('note\ta batch result failed for lack of Claude credit; run JOB --mode direct produces its pending chunks (credit route: the other key, then OpenAI)');
      return new NoCreditError('anthropic');
    };
    if (!opts.wait) { bookAll(job); const r = await collectOnce(job); if (r.noCredit) throw noCreditStop(r); return; }
    const planned = MANIFEST.created;
    for (;;) {
      const lock = acquire(job);
      let r = { open: 1, noCredit: false };
      if (lock.busy) {
        // A lock with no valid pid file names no owner: it stops here as at HEAD, and the message says so.
        if (!lock.pid) throw new Error(`${join(job, '.lock')} names no owner (no valid pid file); remove the folder if no ${TOOL} runs`);
        if (!lock.alive) throw new Error(`${join(job, '.lock')} is held by pid ${lock.pid}, which is not running; remove the folder if no ${TOOL} runs`);
        console.log(`job busy (pid ${lock.pid}); next poll in 60 s`);
      } else {
        try {
          loadJob(job);
          if (MANIFEST.created !== planned) throw new Error(`${job} was planned again while collect waited; run collect again`);
          bookAll(job);
          r = await collectOnce(job);
        } finally { release(); }
      }
      if (r.noCredit) throw noCreditStop(r);
      if (r.open === 0) return;
      await new Promise((res) => setTimeout(res, 60_000));
    }
  }

  const verifySchema = () => ({
    type: 'object', additionalProperties: false, required: ['verdict', 'issues'],
    properties: {
      verdict: { type: 'string', enum: ['ok', 'issues'] },
      issues: { type: 'array', items: { type: 'object', additionalProperties: false,
        required: ['category', 'source_excerpt', 'translation_excerpt', 'explanation'],
        properties: { category: { type: 'string', enum: adapter.verifyCategories }, source_excerpt: { type: 'string' }, translation_excerpt: { type: 'string' }, explanation: { type: 'string' } } } },
    },
  });
  const validCheck = (r) => !!r && (r.verdict === 'ok' || r.verdict === 'issues') && Array.isArray(r.issues);

  async function cmdVerify(job, opts) {
    loadJob(job);
    bookAll(job);
    const client = openaiClient();
    const concurrency = positiveInt(opts.concurrency, 'concurrency', 4);
    const work = selectChunks(opts, (id) => cleanState(job, id) === 'unchecked').map((id) => [id, chunkSrc(job, id), currentOut(job, id), chunkCtx(job, id)]);
    const instructions = adapter.verifyPrompt(MANIFEST);
    const schema = verifySchema();
    let next = 0, noCredit = false;
    async function worker() {
      while (next < work.length && !noCredit) {
        const [id, src, out, ctx] = work[next++];
        const logPath = join(job, 'verify', `${id}.log.json`);
        let res = null;
        try {
          res = await client.responses.create({
            model: OPENAI_MODEL, store: false, reasoning: { effort: 'low' },
            input: [{ role: 'developer', content: instructions }, { role: 'user', content: adapter.verifyContent(src, out, ctx, MANIFEST) }],
            text: { format: { type: 'json_schema', name: 'translation_check', strict: true, schema } },
          });
        } catch (err) {
          if (isOpenaiNoCredit(err)) { noCredit = true; return; }
          fail(`${id}\terror\t${safeError(err)}`);
          continue;
        }
        let result = null;
        try { result = JSON.parse(res.output_text); } catch { /* recorded below */ }
        if (!validCheck(result)) result = null;
        const local = result ? runLocalCheck(src, out, ctx) : null;
        const base = { id: randomUUID(), family: 'openai', model: res.model ?? OPENAI_MODEL, usage: res.usage, at: new Date().toISOString() };
        const record = result
          ? { ...base, src_sha: plannedIn(id), out_sha: sha(out), ...result, local: local.hints, blocking: local.blocking }
          : { ...base, error: 'unreadable_output' };
        writeJson(logPath, [...(checkLog(job, id) ?? []), record]);
        bookChunk(job, id);
        result ? console.log(`${id}\t${result.verdict}\t${result.issues.length} issues${local.blocking.length ? `\t${local.blocking.length} blocking local` : ''}`) : fail(`${id}\terror\tunreadable_output`);
      }
    }
    const settled = await Promise.allSettled(Array.from({ length: concurrency }, worker));
    const failed = settled.find((x) => x.status === 'rejected');
    if (failed) throw failed.reason;
    if (noCredit) { console.log('note\tno OpenAI credit for the check; the check of a Claude-produced chunk goes to Codex (check-request, then record-check --family openai; credit route)'); throw new NoCreditError('openai'); }
  }

  // The issues a fix or the arbiter answers: the check's issues plus the blocking local findings.
  const reportOf = (v) => [...(v?.issues ?? []), ...(v?.blocking ?? []).map((b) => ({ category: 'local_check', explanation: b }))];

  // A chunk whose current translation the local check blocks and the arbiter has not read: `accept` refuses a
  // blocked translation, so no third read can clear it, and its route is a fix round that changes the text, also
  // when the fix rounds are used up or an unreadable arbiter answer left it waiting for the arbiter. A read answer
  // is not such a chunk: a valid replacement replays in the next `arbitrate`, an unresolved one goes to the main
  // session. `fix --only ID --rounds N` with N above its rounds takes it; the new translation is checked again.
  // A local check that cannot run (the app's TypeScript does not load) is no text defect: `accept` still refuses,
  // and the route is to restore the checker, not a paid fix. `localBlocked` is read with `fixable`, whose state gate
  // leaves out a read answer (state `unresolved`); a saved replacement, read field or not, is left out here.
  const fixRounds = (job, id) => outMeta(job, id).fixes.filter((f) => f.mode === 'fix').length;
  function localBlocked(job, id) {
    const out = currentOut(job, id);
    if (out === null || pendingReplacement(job, id, sha(out))) return false;
    const local = runLocalCheck(chunkSrc(job, id), out, chunkCtx(job, id));
    return !local.failed && local.blocking.length > 0;
  }
  const fixable = (job, id) => { const st = cleanState(job, id); return st === 'flagged' || (st === 'arbiter' && localBlocked(job, id)); };
  const fixRoute = (job, id) => `fix JOB --only ${id} --rounds ${fixRounds(job, id) + 1}`;
  async function cmdFix(job, opts) {
    loadJob(job);
    bookAll(job);
    const maxRounds = positiveInt(opts.rounds, 'rounds', 2);
    const ids = selectChunks(opts, (id) => fixable(job, id) && fixRounds(job, id) < maxRounds);
    let key = opts.key || 'A';
    for (const id of ids) {
      const src = chunkSrc(job, id);
      const ctx = chunkCtx(job, id);
      const current = currentOut(job, id);
      const report = currentCheck(job, id);
      const params = buildParams(job, id, src, opts.effort);
      params.messages = [{ role: 'user', content: adapter.fixContent(src, current, reportOf(report), ctx, MANIFEST) }];
      try {
        const p = await produce(params, src, 'fix', key);
        key = p.key;
        const usable = p.text !== null;
        const meta = outMeta(job, id);
        const round = meta.fixes.length + 1;
        meta.fixes.push({ round, ...p.attempt, previous_text: usable ? meta.text : null, report_id: report.id ?? null, issues: reportOf(report) });
        if (usable) { meta.text = adapter.cleanOutput(src, p.text); meta.out_sha = sha(meta.text); meta.out_by = p.attempt.provider; }
        writeJson(metaPath(job, id), meta);
        bookChunk(job, id);
        usable ? console.log(`${id}\tfix round ${round}\tcorrected (${p.attempt.model})`) : fail(`${id}\tfix round ${round}\t${p.attempt.stop_reason}; translation unchanged`);
      } catch (err) {
        if (err instanceof NoCreditError) throw err;
        fail(`${id}\terror\t${safeError(err)}`);
      }
    }
  }

  // The arbiter (Fable through the API; user decision 23 Nov 2026) reads a chunk still flagged after the fix
  // rounds, or a high-risk chunk whose check passed, with the source, the current translation and the check
  // report. It accepts the translation, replaces it with its own final text, or leaves it unresolved for the
  // main session. The request carries no server-side fallback, and an answer is valid only when Fable served it,
  // it parses as the schema, an accept leaves no blocking local finding standing and a replacement is non-empty
  // and passes the local check. Every paid answer is logged in verify/ID.arbiter.json, written before the
  // replacement is applied; the arbiter's acceptance is read from that log, so an interrupted replacement is
  // applied by the next `arbitrate` without a new request. An invalid answer leaves the chunk unresolved.
  const ARBITER_SCHEMA = {
    type: 'object', additionalProperties: false, required: ['decision', 'text', 'reason'],
    properties: {
      decision: { type: 'string', enum: ['accept', 'replace', 'unresolved'] },
      text: { type: 'string', description: 'for replace: the whole final translation of the chunk; otherwise empty' },
      reason: { type: 'string', description: 'one or two sentences: which reported issues are real and what was decided' },
    },
  };
  // { read, problem, candidate, hints }: read is false when Fable did not give a full schema-valid answer (the
  // chunk goes back to the arbiter); problem is set when the answer cannot be used (with read true, the chunk is
  // unresolved and the main session reads it). The replacement is judged as it would be stored (after cleaning).
  function judgeAnswer(message, answer, src, ctx, check) {
    const keys = answer && typeof answer === 'object' ? Object.keys(answer).sort().join(',') : '';
    if (servedModel(message) !== FABLE_MODEL || fallbackModel(message)) return { read: false, problem: `answered by ${servedModel(message)}, not ${FABLE_MODEL}` };
    if (message.stop_reason !== 'end_turn') return { read: false, problem: `stopped with ${message.stop_reason}` };
    if (keys !== 'decision,reason,text' || !['accept', 'replace', 'unresolved'].includes(answer.decision) || typeof answer.text !== 'string' || typeof answer.reason !== 'string') return { read: false, problem: 'no valid decision' };
    if (answer.decision === 'accept' && check?.blocking?.length) return { read: true, problem: `accepted a translation with blocking local findings (${check.blocking.join('; ')})` };
    if (answer.decision === 'replace') {
      const candidate = adapter.cleanOutput(src, answer.text);
      if (candidate.trim() === '' && src.trim() !== '') return { read: true, problem: 'replacement is empty' };
      const local = runLocalCheck(src, candidate, ctx);
      if (local.blocking.length) return { read: true, problem: `replacement fails the local check (${local.blocking.join('; ')})` };
      return { read: true, problem: null, candidate, hints: local.hints };
    }
    return { read: true, problem: null };
  }
  const arbiterContent = (id, src, out, ctx, report) => `${adapter.verifyContent(src, out, ctx, MANIFEST)}\n\n<check_report>\n${JSON.stringify(report, null, 2)}\n</check_report>\n\n${chunkOf(id).high_risk ? 'This chunk is high-risk text; read it whole even if the report is empty.' : 'The translator could not settle this report in its fix rounds.'}`;
  function applyReplacement(job, id, src, entry) {
    const meta = outMeta(job, id);
    meta.fixes.push({ round: meta.fixes.length + 1, mode: 'arbiter', arbiter_id: entry.id, previous_text: meta.text, issues: entry.report ?? [], at: new Date().toISOString() });
    meta.text = adapter.cleanOutput(src, entry.answer.text);
    meta.out_sha = sha(meta.text);
    meta.out_by = 'anthropic';
    writeJson(metaPath(job, id), meta);
  }
  async function cmdArbitrate(job, opts) {
    loadJob(job);
    bookAll(job);
    const maxRounds = positiveInt(opts.rounds, 'rounds', 2);
    for (const { id } of MANIFEST.chunks) {
      const out = currentOut(job, id);
      const p = out !== null && pendingReplacement(job, id, sha(out));
      if (p) { const src = chunkSrc(job, id); chunkCtx(job, id); applyReplacement(job, id, src, p); console.log(`${id}\tarbiter\treplacement from an interrupted run applied`); }
    }
    const needs = (id) => {
      const s = cleanState(job, id);
      if (s === 'arbiter') return true;
      if (s === 'unresolved') return !!opts.again;
      return s === 'flagged' && outMeta(job, id).fixes.filter((f) => f.mode === 'fix').length >= maxRounds;
    };
    const ids = selectChunks(opts, needs);
    if (!ids.length) { console.log('nothing for the arbiter'); return; }
    let key = opts.key || 'A';
    for (const id of ids) {
      const src = chunkSrc(job, id);
      const ctx = chunkCtx(job, id);
      const current = currentOut(job, id);
      const check = currentCheck(job, id);
      const report = reportOf(check);
      const params = {
        model: FABLE_MODEL, max_tokens: adapter.maxTokens ?? 32000,
        output_config: { effort: 'high', format: { type: 'json_schema', schema: ARBITER_SCHEMA } },
        system: [{ type: 'text', text: adapter.arbiterPrompt(MANIFEST), cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: arbiterContent(id, src, current, ctx, report) }],
      };
      try {
        const { value: message, key: used } = await withClaudeKey(key, (client) => client.messages.stream(params).finalMessage());
        key = used;
        let answer = null;
        try { answer = JSON.parse(textOf(message)); } catch { /* judged below */ }
        const j = judgeAnswer(message, answer, src, ctx, check);
        const valid = j.read && j.problem === null && answer.decision !== 'unresolved';
        const result = valid ? (answer.decision === 'accept' ? sha(current) : sha(j.candidate)) : null;
        const entry = { id: randomUUID(), api_key: used, model: servedModel(message), fallback: fallbackModel(message), stop_reason: message.stop_reason, usage: message.usage, answer, read: j.read, valid, problem: j.problem, local: j.hints ?? null, report, in_sha: plannedIn(id), out_sha: sha(current), result_sha: result, at: new Date().toISOString() };
        writeJson(join(job, 'verify', `${id}.arbiter.json`), [...arbiterLog(job, id), entry]);
        bookChunk(job, id);
        if (!j.read) { fail(`${id}\tarbiter\tnot read: ${j.problem}; run arbitrate again`); continue; }
        if (j.problem) { fail(`${id}\tarbiter\tno usable decision: ${j.problem}; read it, or run arbitrate --again`); continue; }
        if (answer.decision === 'unresolved') { fail(`${id}\tarbiter\tunresolved: ${answer.reason}`); continue; }
        if (answer.decision === 'replace') applyReplacement(job, id, src, entry);
        console.log(`${id}\tarbiter\t${answer.decision}\t${answer.reason}`);
      } catch (err) {
        if (err instanceof NoCreditError) {
          const rest = ids.slice(ids.indexOf(id));
          const third = rest.filter((x) => { try { outsideTarget(job, x, 'third-read'); return true; } catch { return false; } });
          console.log(`note\tno Anthropic credit for the arbiter${third.length ? `; for ${third.join(', ')} a Fable subagent reads \`check-request JOB ID --out FILE --purpose third-read\` and \`accept JOB ID --third-read REQUEST_SHA\` records its accept (credit route)` : ''}`);
          for (const x of rest.filter((x) => fixable(job, x) && localBlocked(job, x))) console.log(`note\t${x}: the local check blocks it, so no third read can accept it; run \`${fixRoute(job, x)}\``);
          throw err;
        }
        fail(`${id}\terror\t${safeError(err)}`);
      }
    }
  }

  // A human acceptance is the main session's read. A chunk that waits for the third read (`waitsForThird`) is
  // accepted by a human only after the arbiter read its current translation, or with --third-read REQUEST_SHA
  // after a Fable subagent read that request because the arbiter had no Anthropic credit (credit route): the
  // request is recomputed from the chunk's state, so a read of an earlier translation, check or plan does not
  // match. The third read comes after the second, so it needs a current check of the pair from the other family.
  // A chunk OpenAI produced is accepted only after a Claude side session's check of it is stored (record-check).
  // A chunk already accepted on its current pair is reported as such and left alone.
  function cmdAccept(job, opts) {
    loadJob(job);
    const third = opts['third-read'];
    if ('third-read' in opts && !/^[0-9a-f]{64}$/.test(String(third))) throw new Error('--third-read takes the request_sha of the third-read request the Fable subagent read');
    for (const id of (opts._[0] || '').split(',').filter(Boolean)) {
      if (!chunkOf(id)) { fail(`${id}\tno such chunk`); continue; }
      const out = currentOut(job, id);
      if (out === null) { fail(`${id}\tnot done`); continue; }
      chunkSrc(job, id); chunkCtx(job, id);
      if (pendingReplacement(job, id, sha(out))) { fail(`${id}\ta valid arbiter replacement is saved for this translation; run \`arbitrate JOB --only ${id}\` to apply it`); continue; }
      if (humanAccepted(job, id, out)) { console.log(`${id}\talready accepted`); continue; }
      const state = cleanState(job, id);
      if (state === 'side-check') { fail(`${id}\tOpenAI produced this translation; store a Claude side session's check of it with record-check first`); continue; }
      const local = runLocalCheck(chunkSrc(job, id), out, chunkCtx(job, id));
      if (local.blocking.length) { fail(`${id}\tthe local check blocks this translation (${local.blocking.join('; ')}); a human acceptance does not clear it`); continue; }
      const needsThird = waitsForThird(job, id, sha(out));
      if (needsThird && !third) { fail(`${id}\t${chunkOf(id).high_risk ? 'high-risk' : 'still flagged'}; the arbiter has not read this translation, run arbitrate first (or, after a Fable subagent's third read, accept --third-read REQUEST_SHA)`); continue; }
      if (third && !needsThird) { fail(`${id}\t--third-read is for a chunk that waits for the third read; this one is ${state}`); continue; }
      if (needsThird && !currentCheck(job, id)) { fail(`${id}\tthe third read comes after the check; run verify (or store a Codex check with record-check) first`); continue; }
      if (third && third !== outsideRequest(job, id, 'third-read').request_sha) { fail(`${id}\tthe Fable subagent read another request (an earlier translation, check or plan); write a new check-request --purpose third-read and read again`); continue; }
      writeAtomic(join(job, 'verify', `${id}.accepted`), `${plannedIn(id)} ${sha(out)} human local-ok${third ? ' third-read' : ''}\n`);
      console.log(`${id}\taccepted${third ? ' (third read by a Fable subagent)' : ''}`);
    }
  }

  // An outside read is bound to the request the reader received. `check-request` writes it with `request_sha`,
  // the hash of everything the reader saw: the plan (its id and language), the chunk, the purpose,
  // the family that may read it, the pair (input and translation), the instructions and the content. The engine
  // recomputes the request from the chunk's state when the answer comes back, so an answer about an earlier
  // translation, another plan's instructions or another purpose does not match. Two purposes:
  // - `check`: the other family's check of a chunk with no current check (a Claude side session's check of an
  //   OpenAI-produced chunk, or a Codex check of a Claude-produced one when OpenAI has no credit). The checker
  //   answers {"request_sha","verdict","issues"}; `record-check` stores it as the pair's check when the hash
  //   matches, the declared --family is the one the route allows and the pair still has no current check;
  //   --by names the checker (session or account). No cost: it is not an API response.
  // - `third-read`: a Fable subagent's read of a chunk that waits for the third read, with the arbiter's
  //   instructions and the current check's report; `accept --third-read REQUEST_SHA` records its accept.
  function outsideRequest(job, id, purpose) {
    const src = chunkSrc(job, id), ctx = chunkCtx(job, id), out = currentOut(job, id);
    const body = purpose === 'check'
      ? { family: checkFamily(job, id), categories: adapter.verifyCategories, instructions: adapter.verifyPrompt(MANIFEST), content: adapter.verifyContent(src, out, ctx, MANIFEST), answer: '{"request_sha","verdict":"ok"|"issues","issues":[{"category","source_excerpt","translation_excerpt","explanation"}]}' }
      : { family: 'fable', instructions: adapter.arbiterPrompt(MANIFEST), content: arbiterContent(id, src, out, ctx, reportOf(currentCheck(job, id))), answer: 'accept, replace (with the whole final text) or unresolved, with a reason; the main session runs `accept JOB ID --third-read REQUEST_SHA` for an accept' };
    const request = { tool: TOOL, plan: MANIFEST.plan_id ?? legacyPlanId(job), lang: MANIFEST.lang ?? null, chunk: id, purpose, in_sha: plannedIn(id), out_sha: sha(out), ...body };
    return { ...request, request_sha: sha(JSON.stringify(request)) };
  }
  function outsideTarget(job, id, purpose) {
    if (!chunkOf(id)) throw new Error(`no such chunk ${id}`);
    const state = cleanState(job, id);
    if (purpose === 'check') {
      if (state !== 'side-check' && state !== 'unchecked') throw new Error(`${id} is ${state}; only a chunk without a current check takes an outside check`);
      return;
    }
    if (state === 'not-done') throw new Error(`${id} is not done; translate it first`);
    const out = currentOut(job, id);
    if (pendingReplacement(job, id, sha(out))) throw new Error(`${id}: a valid arbiter replacement is saved for this translation; run \`arbitrate JOB --only ${id}\` to apply it without a new request`);
    const local = runLocalCheck(chunkSrc(job, id), out, chunkCtx(job, id));
    if (local.failed) throw new Error(`${id}: the local check cannot run (${local.failed}); restore it (the app's TypeScript) and run the command again`);
    if (fixable(job, id) && localBlocked(job, id)) {
      throw new Error(`${id}: the local check still blocks this translation, so a third read cannot accept it; run \`${fixRoute(job, id)}\` (it moves to OpenAI without Claude credit)`);
    }
    if (state === 'side-check' || state === 'clean' || !waitsForThird(job, id, sha(out))) throw new Error(`${id} is ${state}; only a chunk that waits for the third read takes one`);
    if (!currentCheck(job, id)) throw new Error(`${id}: the third read comes after the check; run verify (or store a Codex check with record-check) first`);
  }
  function cmdCheckRequest(job, opts) {
    loadJob(job);
    const id = opts._[0];
    const purpose = opts.purpose ?? 'check';
    if (!id || typeof opts.out !== 'string' || !opts.out || !['check', 'third-read'].includes(purpose)) throw new Error('check-request JOB ID --out FILE [--purpose check|third-read]');
    outsideTarget(job, id, purpose);
    const request = outsideRequest(job, id, purpose);
    // Exclusive creation: an existing path (a file, a directory or a symbolic link, dangling or not) is refused.
    try { writeFileSync(opts.out, JSON.stringify(request, null, 2) + '\n', { flag: 'wx' }); } catch (err) {
      if (err.code === 'EEXIST') throw new Error(`--out ${opts.out} exists; give a new file`);
      throw err;
    }
    console.log(`${id}\t${purpose} request for a ${request.family} reader written to ${opts.out}\trequest_sha ${request.request_sha}`);
  }
  function cmdRecordCheck(job, opts) {
    loadJob(job);
    const [id, file] = opts._;
    if (!id || !file || typeof opts.by !== 'string' || !opts.by.trim() || opts.by.trim().startsWith('-') || !['claude', 'openai'].includes(opts.family)) throw new Error('record-check JOB ID FILE --family claude|openai --by WHO');
    outsideTarget(job, id, 'check');
    if (opts.family !== checkFamily(job, id)) throw new Error(`${id} may be checked only by the ${checkFamily(job, id)} family (its producer is ${byOpenai(job, id) ? 'OpenAI' : 'Claude'}); a ${opts.family} check is not stored`);
    const r = JSON.parse(readFileSync(file, 'utf8'));
    const issueKeys = 'category,explanation,source_excerpt,translation_excerpt';
    const ok = r && typeof r === 'object' && Object.keys(r).sort().join(',') === 'issues,request_sha,verdict' && validCheck(r)
      && r.issues.every((i) => i && Object.keys(i).sort().join(',') === issueKeys && adapter.verifyCategories.includes(i.category) && ['source_excerpt', 'translation_excerpt', 'explanation'].every((k) => typeof i[k] === 'string'))
      && (r.verdict === 'ok') === (r.issues.length === 0);
    if (!ok) throw new Error(`${file} is not a check answer (request_sha, and verdict ok with no issues or issues with at least one, in the verify schema)`);
    const request = outsideRequest(job, id, 'check');
    if (r.request_sha !== request.request_sha) throw new Error(`${file} answers another request than the chunk's current one (an earlier translation, another plan or purpose); write a new check-request and check again`);
    const src = chunkSrc(job, id), ctx = chunkCtx(job, id), out = currentOut(job, id);
    const local = runLocalCheck(src, out, ctx);
    const record = { id: randomUUID(), family: opts.family, by: opts.by.trim(), request_sha: request.request_sha, src_sha: plannedIn(id), out_sha: sha(out), verdict: r.verdict, issues: r.issues, local: local.hints, blocking: local.blocking, at: new Date().toISOString() };
    writeJson(join(job, 'verify', `${id}.log.json`), [...(checkLog(job, id) ?? []), record]);
    console.log(`${id}\t${record.family} check by ${record.by} recorded\t${r.verdict}\t${r.issues.length} issues${local.blocking.length ? `\t${local.blocking.length} blocking local` : ''}`);
  }

  function cmdStatus(job) {
    loadJob(job);
    let claude = 0, openai = 0, unpriced = 0;
    const add = (c) => { c === null ? unpriced++ : (c && (claude += c)); };
    const counts = { done: 0, pending: 0, clean: 0, flagged: 0, unchecked: 0, 'side-check': 0, arbiter: 0, unresolved: 0 };
    for (const b of readJson(batchesPath(job), []).filter((x) => !x.collected && !x.retired)) {
      console.log(b.id ? `batch\t${b.id}\tsubmission ${b.submission}\t${untranslated(job, b.chunk_ids)} of ${b.chunk_ids.length} chunks still need a translation; not collected` : heldLine(job, b));
    }
    for (const { id } of MANIFEST.chunks) {
      const meta = outMeta(job, id);
      const addProduced = (r, batch) => { if (r.provider !== 'openai') return add(claudeUsd(r, batch)); const c = openaiCost(r.usage, r.model); c === null ? unpriced++ : (openai += c); };
      for (const a of meta.attempts) if (a.usage) addProduced(a, a.mode === 'batch');
      for (const f of meta.fixes) if (f.usage && f.mode === 'fix') addProduced(f, false);
      for (const x of arbiterLog(job, id)) if (x.usage) add(claudeUsd(x, false));
      for (const x of checkLog(job, id) ?? []) { if (!x.usage) continue; const c = openaiCost(x.usage, x.model ?? OPENAI_MODEL); c === null ? unpriced++ : (openai += c); }
      const state = cleanState(job, id);
      if (state === 'not-done') {
        counts.pending++;
        const last = meta.attempts.at(-1);
        if (last) console.log(`pending\t${id}\tlast attempt: ${last.stop_reason}${last.stop_category ? ` (${last.stop_category})` : ''}`);
        continue;
      }
      counts.done++;
      counts[state]++;
      const out = currentOut(job, id);
      const v = currentCheck(job, id);
      if (state === 'side-check') console.log(`side-check\t${id}\tOpenAI produced this translation (credit route); a Claude side session checks it, then record-check`);
      if (state === 'flagged') console.log(`flagged\t${id}\tafter ${meta.fixes.filter((f) => f.mode === 'fix').length} fix rounds\t${reportOf(v).map((i) => i.category).join(',')}`);
      if (state === 'arbiter') {
        const last = arbiterOn(job, id, sha(out));
        console.log(`arbiter\t${id}\t${pendingReplacement(job, id, sha(out)) ? 'a replacement from an interrupted run waits; run arbitrate' : last ? `the last arbiter call was not a read (${last.problem}); run arbitrate` : chunkOf(id).high_risk ? 'high-risk; run arbitrate' : 'run arbitrate'}`);
      }
      if (state === 'unresolved') {
        const x = arbiterOn(job, id, sha(out));
        console.log(`unresolved\t${id}\t${x.problem ? `no decision: ${x.problem}` : `arbiter: ${x.answer.reason}`}; read it and accept it, or run arbitrate --again`);
      }
      const current = v && v.out_sha === sha(out) && v.src_sha === plannedIn(id);
      if (current && v.local?.length) console.log(`hint\t${id}\t${v.local.join('; ')}`);
      const replaced = arbiterLog(job, id).filter((x) => x.valid && x.in_sha === plannedIn(id) && x.result_sha === sha(out) && x.answer.decision === 'replace').at(-1);
      if (replaced?.local?.length) console.log(`hint\t${id}\tarbiter replacement: ${replaced.local.join('; ')}`);
    }
    console.log(`chunks ${MANIFEST.chunks.length}: ${JSON.stringify(counts)}`);
    console.log(`cost so far: claude $${claude.toFixed(2)}, openai $${openai.toFixed(2)}${unpriced ? `, plus ${unpriced} unpriced responses` : ''}`);
  }

  // A file is written only when every chunk is clean. --allow-flagged writes a preview with --out only: an
  // in-place write always needs every chunk clean. The check that the target is still the one the job planned
  // against and the write are one step under a lock on the resolved destination, shared by every job.
  // A preview folder is closed by construction: --out is a folder that does not exist yet, and this command claims
  // it by creating it (a plain mkdir, which fails for an existing folder under any spelling the filesystem treats
  // as the same), so every entry under it is one this command writes (no symlink, no nested repo) and no other job
  // writes there. It is outside every git work tree or at a path its repo ignores (asked of git with no inherited
  // routing variable; an answer git cannot give refuses). A folder left with nothing written is removed again.
  // So a preview never replaces a tracked file, an app file or another job's target.
  const realPath = (p) => {
    let dir = dirname(resolve(p)), rest = [basename(p)];
    while (!existsSync(dir) && dirname(dir) !== dir) { rest.unshift(basename(dir)); dir = dirname(dir); }
    const base = existsSync(dir) ? realpathSync(dir) : dir;
    const full = join(base, ...rest);
    return existsSync(full) ? realpathSync(full) : full;
  };
  function previewRoot(job, out) {
    const root = realPath(out);
    if (existsSync(root)) throw new Error(`--out ${out} exists; give a new folder`);
    let probe = root;
    while (!existsSync(probe)) probe = dirname(probe);
    const top = gitRun(probe, ['rev-parse', '--show-toplevel']);
    if (top.status === 0) {
      const tree = realpathSync(top.stdout.trim());
      const rel = relative(tree, root);
      const ig = rel && !rel.startsWith('..') ? gitRun(tree, ['check-ignore', '-q', `${rel}/`]) : { status: 1 };
      if (ig.status === 1) throw new Error(`--out ${out} is inside the git work tree ${tree} at a path it does not ignore; give a scratch folder or a git-ignored one`);
      if (ig.status !== 0) throw new Error(`git cannot tell whether --out ${out} is ignored in ${tree}; give a scratch folder`);
    } else if (!/not a git repository/i.test(top.stderr)) throw new Error(`git cannot tell whether --out ${out} is inside a repo; give a scratch folder`);
    mkdirSync(dirname(root), { recursive: true });
    try { mkdirSync(root); } catch (err) { if (err.code === 'EEXIST') throw new Error(`--out ${out} exists; give a new folder`); throw err; }
    return realpathSync(root);
  }
  // The first symlink on the way from the preview folder to a file in it, or null.
  function symlinkOnPath(root, target) {
    let p = root;
    for (const part of relative(root, target).split('/')) {
      p = join(p, part);
      let st;
      try { st = lstatSync(p); } catch { return null; }
      if (st.isSymbolicLink()) return p;
    }
    return null;
  }
  function cmdAssemble(job, opts) {
    loadJob(job);
    if (!opts.out && !opts['in-place']) throw new Error('--out DIR or --in-place');
    if (opts['in-place'] && opts['allow-flagged']) throw new Error('--allow-flagged writes a preview with --out only');
    const guarded = MANIFEST.files.flatMap((x) => [realPath(x.path), ...(x.target ? [realPath(x.target)] : [])]);
    if (opts['in-place']) return writeFiles(job, opts, null, guarded);
    const root = previewRoot(job, opts.out);
    let written = 0;
    try { written = writeFiles(job, opts, root, guarded); }
    finally { if (!written) { try { rmdirSync(root); } catch { /* not empty: keep it */ } } }
  }
  function writeFiles(job, opts, outRoot, guarded) {
    let written = 0;
    for (const f of MANIFEST.files) {
      const ids = MANIFEST.chunks.filter((c) => c.file === f.path).map((c) => c.id);
      const states = ids.map((id) => [id, cleanState(job, id)]);
      const notDone = states.filter(([, s]) => s === 'not-done');
      if (notDone.length) { fail(`skip\t${f.path}\t${notDone.length} chunks not done`); continue; }
      const unclean = states.filter(([, s]) => s !== 'clean').map(([id]) => id);
      if (unclean.length && !opts['allow-flagged']) { fail(`skip\t${f.path}\tnot clean: ${unclean.join(',')}`); continue; }
      const target = adapter.targetPath(f, outRoot ? { ...opts, out: outRoot } : opts);
      if (outRoot) {
        const link = symlinkOnPath(outRoot, target);
        if (link || guarded.includes(realPath(target))) { fail(`skip\t${target}\t${link ? `the preview path passes through the symlink ${link}` : 'the preview path is a source or real target of this job'}`); continue; }
      }
      const dest = realPath(target);
      const r = withPathLock(dest, () => {
        if (sha(readFileSync(f.path, 'utf8')) !== f.sha256) return 'source changed since plan; replan it in a new job';
        const stale = opts['in-place'] ? adapter.targetChanged?.(f) : null;
        if (stale) return stale;
        writeAtomic(target, ids.map((id) => currentOut(job, id)).join(''));
        return null;
      });
      if (r.busy) { fail(`skip\t${target}\tanother job is writing it; run assemble again`); continue; }
      if (r.value) { fail(`skip\t${target}\t${r.value}`); continue; }
      console.log(`wrote\t${target}${unclean.length ? `\tpreview with unclean chunks ${unclean.join(',')}` : ''}`);
      written++;
    }
    console.log(`${written} of ${MANIFEST.files.length} files written`);
    return written;
  }

  const [cmd, jobArg, ...rest] = process.argv.slice(2);
  const commands = { plan: cmdPlan, run: cmdRun, collect: cmdCollect, receipt: cmdReceipt, verify: cmdVerify, fix: cmdFix, arbitrate: cmdArbitrate, accept: cmdAccept, 'check-request': cmdCheckRequest, 'record-check': cmdRecordCheck, status: cmdStatus, assemble: cmdAssemble };
  if (!commands[cmd] || !jobArg) { console.error(`usage: ${TOOL} ${Object.keys(commands).join('|')} JOB ...`); process.exit(2); }
  const job = resolve(jobArg);
  JOB_NAME = job.split('/').slice(-2).join('/');
  const opts = parseArgs(rest, new Set(['--in-place', '--wait', '--allow-flagged', '--replace', '--takeover', '--retire', '--again', ...(adapter.flags ?? [])]));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { release(); process.exit(130); });
  try {
    if (!(cmd === 'collect' && opts.wait)) lockJob(job, TOOL);
    await commands[cmd](job, opts);
  } catch (err) {
    if (err instanceof NoCreditError) { console.error(`error: ${err.message}`); process.exitCode = NO_CREDIT_EXIT; }
    else { console.error(`error: ${err?.status ? safeError(err) : err.message}`); process.exitCode = 2; }
  } finally {
    release();
  }
}
