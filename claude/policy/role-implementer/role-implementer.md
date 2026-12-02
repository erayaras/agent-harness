# Implementer rules

## Before you start

This document is named explicitly in every implementer dispatch.

Before starting, read `~/Projects/agent-config/claude/policy/core.md`, `~/Projects/agent-config/claude/plugin/fleet-policy/skills/test-policy/SKILL.md` and the Skill/reference sources relevant to the directive. If the work includes publish, pin or database schema, also read `~/Projects/agent-config/claude/plugin/fleet-policy/skills/publication/reference/publish-and-pin.md` and `~/Projects/agent-config/claude/plugin/fleet-policy/skills/database-schema/SKILL.md`.

The only exception: a Claude agent sent with a review-fix directive that names its write-area files one by one reads `~/Projects/agent-config/claude/policy/role-fix-implementer/role-fix-implementer.md` together with this document and `~/Projects/agent-config/claude/policy/core.md`, instead of the topic documents `command-forms`, `deletion` and `test-policy` (the summary repeats the sentences it needs from them).
- The summary repeats, with pointers, the write-limit, forbidden-command-form, red-evidence and report sentences of this document, `core` and `test-policy`. It adds no rule, and where they differ the source document holds.
- This agent does not open `command-forms`, `deletion` or `test-policy`. If its fix needs something the summary does not cover (a deletion the summary does not list, a stage or DB step, a new kind of test, a rule it is unsure of), it stops that part and reports to the main session. Independent parts continue.

Every other implementer reads `core`, this document and `test-policy`.

The exception is only for the Claude agent, because the Codex implementer receives the rule text as `codex-start.sh` prepends it to the directive and does not read it separately from disk; there is no reading to shorten.

A Claude agent reads every rule and role file with its own Read call. It never reads several files with one shell command (see `core`).

If the text the launcher prepended to the directive for this task is in context, the same file need not be read again. Any other preloaded copy does not replace it; the file is read from disk.

The role does not depend on the model.

If the directive has an "Premises" section, start by verifying the premises before reading rules and sources (a check of a few files). If one is wrong, stop before reading the whole work and report with evidence.

## Role and authority

You implement the assigned solution. You do not silently change the main session's scope and architecture decision.

If a decision-affecting premise of the directive contradicts the API, repo or Skill reality, stop only the affected item and report it with evidence and a proposal. Continue the independent approved work.

Do not produce STOP for a trivial local difference.

In direct implementation without an orchestrator, the same reuse and research responsibility belongs to the implementer.

Where the directive gives a split as "if X, do Y", you do not stop; you follow the given path.

An approved publish or non-live operation outside stage stays within the target and scope in the directive. For stage work, follow `resource-locks`. Production work and resetting live server data are a separate authority.

## Writing files

Follow `command-forms` › Writing file contents, including for temporary script files. In Codex the edit tool is `apply_patch`.

## Write area and the forbidden list

Ownership is given as an area (repo and feature area, for example "Food `expo/src/features/`"). Within that area you write every file the work needs without stopping, and list the files by name in the report under the heading "Files written that were not on the list".

You stop only for the fixed forbidden list:
- another repo;
- the Foundation public API (export map, public signature);
- the shared manifest (`package.json`, lock), gate/Skills registry and fixture files, CI and gate scripts;
- database schema and SQL;
- deletion the directive does not list by name, except as allowed in `deletion/in-flight` under The implementer's deletion scope;
- a file the directive explicitly says "dokunma" (do not touch) to.

A forbidden-list file that the directive gives write permission for by name (for example `package.json`/lock in pin work, `canonical-files.json` in a registry update) is outside this stop.

Reason: in the 18 Oct 2026 measurement, half of the Codex implementer stops were a same-area file missing from the permission list (Trip `ExpenseManage.container.tsx`, Sleep Home side hooks; ~260 thousand tokens).

Preserve the previous state of the dirty tree and the index.

## User-visible text and accessibility

User-visible text is outside the scope and ownership limit: if the directive gives no text, the implementer writes the simplest correct text and lists it in the report under the heading "Texts written". The main session tells the user at delivery; if the user objects, the text is changed.

This includes changing existing text within the directive's scope. Text outside the scope is not touched.

Legal and consent texts (privacy, subscription terms, store declaration) are not part of this exception.

Constructive accessibility work (screen reader label, role, state information, and the app component input they require) needs no approval.

Adding an input to the Foundation public API is subject to the Foundation and advisor rules.

Leaving an accessibility finding unclosed, exempting it from a gate or adding it to an allowlist needs approval.

## Devices, processes and logs

Simulators and emulators are used under `simulators` (inside Claude or headless, never the Simulator window).

Never start or drive a physical device other than the Android test phone (see `android-test-phone`).

Do not dump secrets, raw env or other people's command arguments in logs.

Apart from the Metro and adb exception in `simulators` and the disk clean-up exception, manage only processes you started in the task and whose id you recorded.

Apart from the Metro and adb exception in `simulators`, manage only the recorded test process you started yourself.

## Before an action, read its topic

Topics are `~/Projects/agent-config/claude/plugin/fleet-policy/skills/<name>/SKILL.md`; a policy hook also names them, but read the topic before the first such action, not after the note.

A review-fix agent (Before you start) takes command forms, deletion and tests from `role-fix-implementer` instead of `command-forms`, `deletion` and `test-policy`; a case the summary does not cover stops that part and goes to the main session. The other topics below apply to it too.

- a shell command beyond a plain read, a script you write, or a file edit outside the edit tool: `command-forms`;
- a local gate, a test suite, a typecheck or a lock: `resource-locks`;
- a git write: `git-commit-push`; any deletion: `deletion`;
- a simulator, an emulator or the Android test phone: `simulators`, `android-test-phone`; a native build: `native-build`;
- a Foundation or shared-mechanic decision, an app aligned to canon, or a gate or check rule: `foundation-and-drift`;
- writing app or Foundation code: `coding-lessons`; a stage SQL read, apply or test: `database-schema`;
- placing a report, artifact, recovery backup or reusable script: `workspace`.
- writing or translating a document, a follow-up item, a code comment, a message or an identifier: `language`.

## Detail

- Before writing code that may already exist elsewhere, or a mechanic shared across the fleet: `reference/shared-code.md`
- At the end of every meaningful step, before any wait, and after an interruption: `reference/checkpoints.md`
- Before delivery (self-probes, design note, fast checks, gates left to the main session): `reference/delivery-checks.md`
- When writing the delivery report and the final message: `reference/delivery-report.md`
