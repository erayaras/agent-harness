#!/usr/bin/env node
// Builds src/models.js from data/catalog.json, the researched record of every documented first-party Claude and
// OpenAI API model (each with its status, published rates, source pages and the date they were read). Run it after
// data/catalog.json is updated: `npm run build:models`. It maps the research fields onto the package's entry shape
// and stops on anything it does not recognise (an unknown field, a dangling alias or family link, a tariff whose
// structure the cost functions do not read), so a field never drops silently.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
export const IN = fileURLToPath(new URL('data/catalog.json', root));
export const OUT = fileURLToPath(new URL('src/models.js', root));

const fail = (msg) => { throw new Error(`build-models: ${msg}`); };
const isDate = (v) => v === null || /^\d{4}-\d{2}-\d{2}$/.test(v);
const known = (row, keys, where) => {
  for (const k of Object.keys(row)) if (!keys.includes(k)) fail(`${where}: unknown field ${k}`);
};
const dates = (row, keys, where) => {
  for (const k of keys) if (!isDate(row[k] ?? null)) fail(`${where}: ${k} is not YYYY-MM-DD`);
};
const STATUS = new Set(['active', 'deprecated', 'retired']);
const status = (v, where) => {
  if (v === null) return 'unconfirmed';
  if (!STATUS.has(v)) fail(`${where}: status ${v}`);
  return v;
};
const notesOf = (row, where) => Object.fromEntries([['pricing', row.pricingNote], ['availability', row.pricingAvailability],
  ['evidence', row.evidenceNote]].filter(([k, v]) => {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'string') fail(`${where}: ${k} note is not a string`);
  return true;
}));

const ANTHROPIC_KEYS = ['id', 'displayName', 'aliasOf', 'aliases', 'snapshotId', 'status', 'deprecatedAt', 'retirementAt',
  'retirementNotBefore', 'verifiedOrganizationOnly', 'pricing', 'longContext', 'sources', 'pricingNote', 'pricingAvailability'];
const CLAUDE_OVERVIEW = 'https://platform.claude.com/docs/en/models/overview';
const CLAUDE_TOKEN_COUNTING = 'https://platform.claude.com/docs/en/build-with-claude/token-counting';
const BAND_KEYS =['band', 'input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'batch'];

function anthropicTariff(m, where) {
  const p = m.pricing;
  if (p === null || p === undefined) return null;
  known(p, ['currency', 'unit', 'standard', 'fastMode', 'usInferenceMultiplier'], `${where} pricing`);
  if (p.currency !== 'USD' || p.unit !== 'per_1m_tokens') fail(`${where}: pricing in ${p.currency} ${p.unit}`);
  const lc = m.longContext;
  const t = lc?.threshold ?? null;
  if (t) {
    known(t, ['inputTokens', 'appliesAbove', 'includesCacheReads', 'includesCacheWrites', 'appliesToWholeRequest'], `${where} threshold`);
    if (!Number.isInteger(t.inputTokens) || t.appliesAbove !== true || t.appliesToWholeRequest !== true
      || typeof t.includesCacheReads !== 'boolean' || typeof t.includesCacheWrites !== 'boolean') fail(`${where}: threshold shape`);
  }
  const bands = p.standard.map((b) => {
    known(b, BAND_KEYS, `${where} band`);
    if (b.batch) known(b.batch, ['discountPercent', 'input', 'output', 'cacheRateMultiplier'], `${where} batch`);
    return { band: b.band, input: b.input, output: b.output, cacheRead: b.cacheRead, cacheWrite5m: b.cacheWrite5m,
      cacheWrite1h: b.cacheWrite1h, batch: b.batch ?? null };
  });
  const names = bands.map((b) => b.band).join(',');
  const shaped = t ? names === 'up-to-threshold,over-threshold' : bands.length === 1 && bands[0].band === null;
  if (!shaped) fail(`${where}: ${bands.length} bands [${names}] with threshold ${!!t}`);
  return {
    kind: 'anthropic-tokens',
    bands,
    threshold: t && { inputTokens: t.inputTokens, includesCacheReads: t.includesCacheReads, includesCacheWrites: t.includesCacheWrites },
    fast: p.fastMode ?? null,
    usInferenceMultiplier: p.usInferenceMultiplier ?? null,
  };
}

function anthropicEntry(m, checked) {
  const where = `anthropic ${m.id}`;
  known(m, ANTHROPIC_KEYS, where);
  dates(m, ['deprecatedAt', 'retirementAt', 'retirementNotBefore'], where);
  if (m.longContext) known(m.longContext, ['contextWindowTokens', 'standardRatesAcrossWindow', 'threshold'], `${where} longContext`);
  const access = m.verifiedOrganizationOnly === true ? 'verified-organizations' : m.verifiedOrganizationOnly === false ? null : 'unpublished';
  const tariff = anthropicTariff(m, where);
  // Served models (active or deprecated): "All current models support text and image input, text output"
  // (CLAUDE_OVERVIEW, read 25 Nov 2026), served on the Messages API, and on Message Batches where a batch rate is
  // published; token counting on active ones: "All active models support token counting" (CLAUDE_TOKEN_COUNTING,
  // read 25 Nov 2026). Retired ones: not published, so null.
  const served = m.status === 'active' || m.status === 'deprecated';
  const active = m.status === 'active';
  const extra = [CLAUDE_OVERVIEW, ...(active ? [CLAUDE_TOKEN_COUNTING] : [])].filter((u) => served && !m.sources.includes(u));
  return {
    provider: 'anthropic', id: m.id, name: m.displayName ?? null, aliasOf: m.aliasOf ?? null,
    status: status(m.status, where), deprecated: m.deprecatedAt ?? null, retires: m.retirementAt ?? null,
    retiresNotBefore: m.retirementNotBefore ?? null, access,
    inputModalities: served ? ['text', 'image'] : null, outputModalities: served ? ['text'] : null,
    surfaces: served ? ['v1/messages', ...(tariff?.bands.every((b) => b.batch) ? ['v1/messages/batches'] : []),
      ...(active ? ['v1/messages/count_tokens'] : [])] : null,
    contextWindow: m.longContext?.contextWindowTokens ?? null,
    tariff, familyTariff: null, notes: notesOf(m, where),
    details: { snapshotId: m.snapshotId ?? null },
    sources: [...m.sources, ...extra], checked,
  };
}

const OPENAI_KEYS = ['id', 'displayName', 'aliasOf', 'relatedModelIds', 'defaultSnapshotId', 'modelFamilyPricingId',
  'inputModalities', 'outputModalities', 'apiSurfaces', 'reasoning', 'status', 'deprecatedAt', 'retirementAt',
  'restrictedAccess', 'contextThreshold', 'pricing', 'sources', 'pricingRules', 'pricingNote', 'pricingAvailability',
  'evidenceNote', 'lifecycleEvents', 'lifecycleDateBasisModelId', 'openWeights'];
const ROW_KEYS = ['tier', 'modality', 'unit', 'context', 'input', 'output', 'cachedInput', 'cacheWrite30m', 'cacheWrite12h',
  'source', 'sourceLine', 'currency', 'amount', 'derivation', 'effectiveFrom', 'effectiveThrough', 'effectiveTimezone',
  'estimate', 'meteredPer', 'metric', 'promotionalAtLeastThrough', 'quality', 'training'];

function openaiTariff(m, where) {
  // The threshold is checked on every row, an unpriced one included, so a malformed record never passes unseen.
  const t = m.contextThreshold ?? null;
  if (t) known(t, ['inputTokens', 'appliesAbove', 'appliesToWholeRequest', 'cachedInputCountsTowardThreshold'], `${where} threshold`);
  if (t && ![true, false, null].includes(t.cachedInputCountsTowardThreshold ?? null)) fail(`${where}: cachedInputCountsTowardThreshold is not true, false or null`);
  if (m.pricing === null || m.pricing === undefined || m.pricing.length === 0) return null;
  for (const r of m.pricing) {
    known(r, ROW_KEYS, `${where} pricing row`);
    if (r.currency !== 'USD') fail(`${where}: row in ${r.currency}`);
    if (![null, 'short', 'long'].includes(r.context ?? null)) fail(`${where}: row context ${r.context}`);
  }
  return {
    kind: 'openai',
    rows: m.pricing,
    threshold: t && Number.isInteger(t.inputTokens) && t.appliesAbove === true && t.appliesToWholeRequest === true
      ? { inputTokens: t.inputTokens, cachedInputCounts: t.cachedInputCountsTowardThreshold ?? null } : null,
    rules: m.pricingRules ?? null,
  };
}

function openaiEntry(m, checked) {
  const where = `openai ${m.id}`;
  known(m, OPENAI_KEYS, where);
  dates(m, ['deprecatedAt', 'retirementAt'], where);
  const details = {};
  for (const k of ['reasoning', 'openWeights', 'defaultSnapshotId', 'relatedModelIds', 'lifecycleEvents', 'lifecycleDateBasisModelId']) {
    if (m[k] !== undefined && m[k] !== null) details[k] = m[k];
  }
  return {
    provider: 'openai', id: m.id, name: m.displayName ?? null, aliasOf: m.aliasOf ?? null,
    status: status(m.status, where), deprecated: m.deprecatedAt ?? null, retires: m.retirementAt ?? null,
    retiresNotBefore: null, access: m.restrictedAccess ?? null,
    inputModalities: m.inputModalities ?? null, outputModalities: m.outputModalities ?? null, surfaces: m.apiSurfaces ?? null,
    contextWindow: null,
    tariff: openaiTariff(m, where), familyTariff: m.modelFamilyPricingId ?? null, notes: notesOf(m, where),
    details, sources: m.sources, checked,
  };
}

// The text of src/models.js for the research data.
export function render(data) {
  known(data, ['readAt', 'anthropic', 'openai'], 'catalog');
  if (data.readAt === null || !isDate(data.readAt)) fail('readAt');
  const checked = data.readAt;
  const entries = [...data.anthropic.map((m) => anthropicEntry(m, checked)), ...data.openai.map((m) => openaiEntry(m, checked))];

  // Links resolve inside the same provider; Anthropic's `aliases` lists must mirror the `aliasOf` links.
  const ids = new Set();
  for (const e of entries) {
    const key = `${e.provider}:${e.id}`;
    if (ids.has(key)) fail(`${key} listed twice`);
    ids.add(key);
    if (!Array.isArray(e.sources) || e.sources.length === 0) fail(`${key}: no sources`);
  }
  for (const e of entries) {
    for (const [field, target] of [['aliasOf', e.aliasOf], ['familyTariff', e.familyTariff]]) {
      if (target !== null && !ids.has(`${e.provider}:${target}`)) fail(`${e.provider}:${e.id}: ${field} ${target} is not listed`);
    }
  }
  for (const m of data.anthropic) {
    const listed = [...(m.aliases ?? [])].sort().join(',');
    const linked = data.anthropic.filter((x) => x.aliasOf === m.id).map((x) => x.id).sort().join(',');
    if (listed !== linked) fail(`anthropic ${m.id}: aliases [${listed}] but aliasOf links [${linked}]`);
  }
  return `// Generated by scripts/build-models.mjs from data/catalog.json (read ${checked}). Do not edit by hand.\n`
    + `export const ENTRIES = ${JSON.stringify(entries, null, 1)};\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = render(JSON.parse(readFileSync(IN, 'utf8')));
  writeFileSync(OUT, text);
  console.log(`src/models.js written from ${IN}`);
}
