# @erayaras/ai-models

One catalog of every documented first-party Claude and OpenAI API model, with each model's published tariff, pure cost
functions over those tariffs, and a classifier for provider errors (no credit, auth, rate limit, ...). No dependencies,
plain ESM with TypeScript declarations. In this repository it is a workspace package used by `api/`.

Keys, clients, retries, Batch orchestration, cost ledgers and usage measurement stay in the consumers.

## Use

```js
import { findModel, listModels, claudeUsage, claudeCost, openaiUsage, openaiTextCost, openaiImageCost, classifyError } from '@erayaras/ai-models';

findModel('anthropic', 'claude-opus-5-5');            // entry, or null
listModels({ provider: 'openai', status: 'active', output: 'image' });

claudeCost(response.model, claudeUsage(response.usage));               // dollars, or null when it cannot price
claudeCost(model, claudeUsage(item.result.message.usage), { batch: true });
openaiTextCost(response.model, openaiUsage(response.usage));
openaiImageCost(model, openaiUsage(response.usage), { at: servedAt });

classifyError('anthropic', err).reason;  // 'no_credit' | 'auth' | 'permission' | 'not_found' | 'rate_limited' | 'overloaded' | 'server' | 'bad_request' | 'unknown'
```

- **Entries.** One per exact API id; an alias or dated snapshot is its own entry and names its target in `aliasOf`.
  Each has status (`active`, `deprecated`, `retired`, or `unconfirmed` when the provider names the id without a
  status), deprecation and retirement dates, access limits, input and output modalities and API surfaces (for Claude:
  text and image in, text out, the Messages API, and Message Batches where a batch rate is published, on every served
  model, and token counting on every active one; null for retired ones), the context window (Claude), its own tariff or null, the source pages and the date
  they were read (`checked`). Entries are frozen.
- **Cost.** Pass the model that served the usage. The result is US dollars at public list rates, or null when the
  usage cannot be priced: an unknown model, an id without a tariff of its own, a rate the provider does not publish,
  a band the usage cannot be placed in, or malformed usage. Covered: Claude standard and Message Batches with cache
  reads and 5-minute and 1-hour writes, and Claude Haiku 5.5's prompt threshold (cache tokens counted, whole request
  repriced); OpenAI text at the standard tier with cached input, 30-minute and 12-hour cache writes and the
  long-context threshold (272K input tokens; for GPT-6.2 Sol cached input counts toward it, inferred from its billed
  spend (`notes.evidence`); for a model whose catalog entry records that rule as unknown, usage the rule would place in
  either band is null); OpenAI Images token rates. OpenAI rows with effective
  dates are chosen by `at`, the serving time; for a model that has such rows the cost is null without it, so no
  function reads the clock. Not covered, so priced as null or not at all: fast and priority tiers, OpenAI Batch, Flex
  and background discounts, per-image, audio, video and character units, regional or US-only uplifts.
- **Errors.** `classifyError` reads the structured fields of an error thrown by any version of either SDK, of a
  Message Batches item error, or of a bare error body. It returns the reason and safe fields only (status, provider
  error type and code, request id, retry-after seconds), never the provider's message.

## Updating the catalog

`data/catalog.json` is the researched record of the providers' model, deprecation and pricing pages; `src/models.js`
is generated from it and never edited by hand.

1. Replace `data/catalog.json` with a new reading of the provider pages (same structure; `readAt` the day read).
2. `npm run build:models`. It stops on any field, link or tariff shape it does not recognise, so nothing drops
   silently; extend `scripts/build-models.mjs` and `index.d.ts` together when the providers add one.
3. `npm test`. A test fails when `src/models.js` is not the generator's output for the data.
4. Bump the version and update the consumers' exact pins with their lockfiles.
