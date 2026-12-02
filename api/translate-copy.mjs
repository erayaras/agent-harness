#!/usr/bin/env node
// App copy translation: an Expo app's English copy modules (`expo/src/**/en/*.ts`) into one of the app's
// languages, with the Claude API translating, the OpenAI API checking and Fable arbitrating (rule:
// skills/mobile-foundation-patterns/references/localization-standard.md › Translation). The commands, job
// state, checks, fixes, arbitration, cost and exit codes are the shared translation engine's
// (lib/translation-engine.mjs; usage in README.md); this file is the copy adapter. A chunk is one whole module:
// the target module is written whole, because word order, plural branches and template expressions change
// with the language.
//
//   plan JOB --app DIR --lang TAG [--files PATH,PATH] [--all] [--high-risk PART,PART] [--glossary FILE]
//        [--effort medium] [--replace]
//        DIR is the app repository (or its expo/ folder); TAG is one of the app's languages in
//        expo/localization.config.json other than English. Without --files every English module is considered;
//        a module is planned when its target is missing, or when its English changed in git since the target's
//        last commit (then the current target and the English diff go with it, and only the changed part is
//        translated); --all plans every considered module whole. --high-risk marks modules whose path contains
//        one of the parts (legal and consent text, the paywall, email, health wording in a nutrition app): they pass
//        the arbiter even when the check is clean.
//   assemble JOB --in-place | --out DIR [--allow-flagged]
//        --in-place writes each target module in the app; a target that changed since plan is skipped.
//        Then run the app's own typecheck, copy-discipline check, lint and tests.
import { copyAdapter } from './lib/copy-adapter.mjs';
import { runTranslationCli } from './lib/translation-engine.mjs';

await runTranslationCli(copyAdapter);
