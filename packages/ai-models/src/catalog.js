// The catalog: one frozen list of model entries, one per exact API id (an alias or snapshot id is its own entry and
// names its target in `aliasOf`). src/models.js is generated from data/catalog.json by scripts/build-models.mjs and
// carries each entry's sources and the date they were read.
import { ENTRIES } from './models.js';

const freeze = (v) => {
  if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); }
  return v;
};

export const MODELS = freeze(ENTRIES);

const INDEX = new Map();
for (const m of MODELS) {
  const key = `${m.provider}:${m.id}`;
  if (INDEX.has(key)) throw new Error(`ai-models: ${key} is listed twice`);
  INDEX.set(key, m);
}

// The entry for a provider's exact model id, alias or snapshot id, or null.
export const findModel = (provider, id) => INDEX.get(`${provider}:${id}`) ?? null;

// Entries matching every given field: provider, status, an API surface the entry lists (e.g. 'v1/responses'), and
// an output modality it lists (e.g. 'image'). An entry whose surfaces or modalities are unpublished (null) is left
// out by those filters.
export const listModels = ({ provider, status, surface, output } = {}) => MODELS.filter((m) =>
  (provider === undefined || m.provider === provider) && (status === undefined || m.status === status)
  && (surface === undefined || (m.surfaces ?? []).includes(surface))
  && (output === undefined || (m.outputModalities ?? []).includes(output)));
