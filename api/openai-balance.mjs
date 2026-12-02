#!/usr/bin/env node
// OpenAI balance count, shared by every session, with the $20 floor (rule: `~/Projects/agent-config/claude/policy/role-main-session/reference/subagents-and-models.md` ›
// "API first for bulk text work"). Commands and states: lib/balance.mjs.
// Files: ~/Projects/follow-ups/in-flight/logs/openai-balance.tsv and openai-balance-reservations.tsv
// (OPENAI_BALANCE_FILE overrides the first; the second sits next to it).
import { PROVIDERS, run } from './lib/balance.mjs';

run(PROVIDERS.openai, process.argv.slice(2));
