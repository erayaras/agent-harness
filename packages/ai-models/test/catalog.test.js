// The generated catalog against its research data, and the generator's refusals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { render, IN, OUT } from '../scripts/build-models.mjs';
import { MODELS, findModel, listModels } from '../src/index.js';

const research = () => JSON.parse(readFileSync(IN, 'utf8'));

test('src/models.js is the generator output of data/catalog.json', () => {
  assert.equal(readFileSync(OUT, 'utf8'), render(research()), 'run npm run build:models');
});

test('every researched id is one entry, with sources and the read date', () => {
  const data = research();
  assert.equal(MODELS.length, data.anthropic.length + data.openai.length);
  for (const m of MODELS) {
    assert.ok(m.sources.length > 0, m.id);
    assert.equal(m.checked, data.readAt);
  }
});

test('lookup by exact id, alias and snapshot; unknown ids are null', () => {
  assert.equal(findModel('anthropic', 'claude-opus-5-5').name, 'Claude Opus 5.5');
  assert.equal(findModel('anthropic', 'claude-haiku-4-5').aliasOf, 'claude-haiku-4-5-20251001');
  assert.equal(findModel('anthropic', 'claude-haiku-4-5-20251001').aliasOf, null);
  assert.equal(findModel('openai', 'claude-opus-5-5'), null, 'ids are per provider');
  assert.equal(findModel('anthropic', 'claude-opus-9'), null);
});

test('the models the consumers use today are listed with a tariff', () => {
  for (const id of ['claude-opus-5-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-sonnet-5-5']) {
    assert.equal(findModel('anthropic', id)?.tariff?.kind, 'anthropic-tokens', id);
  }
  for (const id of ['gpt-6.2-sol', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']) {
    assert.equal(findModel('openai', id)?.tariff?.kind, 'openai', id);
  }
});

test('status, retirement and access come from the research', () => {
  const s45 = findModel('anthropic', 'claude-sonnet-4-5');
  assert.equal(s45.status, 'deprecated');
  assert.equal(s45.retires, '2026-11-30');
  assert.equal(findModel('anthropic', 'claude-mythos-5-2').access, 'verified-organizations');
  assert.equal(findModel('anthropic', 'claude-mythos-preview').access, 'unpublished');
  assert.equal(findModel('anthropic', 'claude-opus-5-5').access, null);
  assert.equal(findModel('anthropic', 'claude-3-opus-20240229').tariff, null);
});

test('listModels filters by provider, status, surface and output modality', () => {
  const active = listModels({ provider: 'anthropic', status: 'active' }).map((m) => m.id);
  assert.ok(active.includes('claude-opus-5-5'));
  assert.ok(!active.includes('claude-sonnet-4-5'));
  assert.ok(listModels({ provider: 'openai' }).every((m) => m.provider === 'openai'));
  const images = listModels({ output: 'image', status: 'active' }).map((m) => m.id);
  assert.ok(images.includes('gpt-image-2.6-sunburst'));
  assert.ok(!images.includes('gpt-6.2-sol'));
  assert.ok(listModels({ surface: 'v1/responses' }).some((m) => m.id === 'gpt-6.2-sol'));
  const claudeText = listModels({ provider: 'anthropic', output: 'text', surface: 'v1/messages/batches' }).map((m) => m.id);
  assert.ok(claudeText.includes('claude-haiku-5-5') && claudeText.includes('claude-sonnet-4-5'), 'served Claude models');
  assert.ok(!claudeText.includes('claude-3-opus-20240229'), 'retired: unpublished');
  assert.deepEqual(findModel('anthropic', 'claude-sonnet-5-5').inputModalities, ['text', 'image']);
  assert.ok(!findModel('anthropic', 'claude-mythos-preview').surfaces.includes('v1/messages/batches'), 'no batch rate published');
  const counting = listModels({ provider: 'anthropic', surface: 'v1/messages/count_tokens' }).map((m) => m.id);
  assert.deepEqual(counting.sort(), listModels({ provider: 'anthropic', status: 'active' }).map((m) => m.id).sort(), 'token counting: every active model');
});

test('entries are frozen', () => {
  const m = findModel('anthropic', 'claude-opus-5-5');
  assert.throws(() => { m.tariff.bands[0].input = 0; }, TypeError);
  assert.throws(() => { MODELS.push({}); }, TypeError);
});

test('the generator refuses data it does not recognise', () => {
  const cases = [
    ['an unknown field', (d) => { d.openai[0].newField = 1; }, /unknown field newField/],
    ['a dangling alias', (d) => { d.openai.find((m) => m.aliasOf).aliasOf = 'gpt-none'; }, /aliasOf gpt-none is not listed/],
    ['a dangling family link', (d) => { d.openai.find((m) => m.modelFamilyPricingId).modelFamilyPricingId = 'gpt-none'; }, /familyTariff gpt-none/],
    ['an aliases list out of step with aliasOf', (d) => { d.anthropic.find((m) => m.aliases).aliases.push('claude-x'); }, /aliases/],
    ['a single-band tariff with no band', (d) => { d.anthropic.find((m) => m.id === 'claude-opus-5-5').pricing.standard = []; }, /0 bands/],
    ['a threshold tariff with one band', (d) => { d.anthropic.find((m) => m.id === 'claude-haiku-5-5').pricing.standard.pop(); }, /bands/],
    ['a duplicate id', (d) => { d.openai.push(structuredClone(d.openai[0])); }, /listed twice/],
    ['an unknown status', (d) => { d.anthropic[0].status = 'paused'; }, /status paused/],
    ['a malformed date', (d) => { d.anthropic[0].retirementAt = '6 Nov 2024'; }, /retirementAt/],
    ['a threshold cache rule that is not a boolean', (d) => { d.openai.find((m) => m.id === 'gpt-6.2-sol').contextThreshold.cachedInputCountsTowardThreshold = 'true'; }, /cachedInputCountsTowardThreshold/],
    ['a threshold cache rule that is not a boolean on an unpriced row', (d) => { d.openai.find((m) => m.id === 'gpt-5.4-2026-03-05').contextThreshold.cachedInputCountsTowardThreshold = 'true'; }, /cachedInputCountsTowardThreshold/],
    ['a note that is not text', (d) => { d.openai.find((m) => m.id === 'gpt-6.2-sol').evidenceNote = 1; }, /evidence note is not a string/],
  ];
  for (const [name, change, error] of cases) {
    const d = research();
    change(d);
    assert.throws(() => render(d), error, name);
  }
});
