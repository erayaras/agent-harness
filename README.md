# Agent harness

The operating layer I use to build and maintain eight Expo/React Native apps (three of them on the App Store) and their
Supabase backends with **Claude Code** and **Codex**. One main session plans and decides; role-based agents research,
implement and review; the user keeps the authority to commit and push, deletions and anything live, and makes the product
decisions unless they delegate them for unattended work.

This repository is a curated snapshot of the private repository the harness runs from. It contains the parts that show
how the system works: the policy documents, the agent definitions, the policy hook, the review-to-commit acceptance chain
and the API tools behind it, with their tests. It does not carry the source repository's history, and it is meant to be
read and tested rather than installed as a working harness (see [What runs from this checkout](#what-runs-from-this-checkout)).

## The ideas in one minute

- **Spec-driven delegation.** Delegated work starts as a written directive with scope, owned files and acceptance
  criteria. The implementer works from the directive, not from a chat history, and stops the affected item when a
  premise turns out to be wrong instead of improvising.
- **Roles, not models.** The main session keeps architecture, scope and acceptance. Implementer, reviewer, researcher and
  scout are roles with their own rules and limits, independent of the model that fills them. The user chooses who
  implements and who reviews; the default is that Codex writes and Claude reviews.
- **Independent review of code changes.** A code change goes to an independent reviewer, by default the other model,
  which answers `ACCEPT`, `FIX` or `MISSING VERIFICATION`; fix rounds repeat until it accepts. The written exceptions are
  non-code changes such as documents, mechanical outputs that carry no behaviour (a version bump, a lock file), and a
  verified one-value change to tool code that adds no branch and touches nothing sensitive. The user may also choose the
  main session as reviewer, which is recorded as an exception to independence.
- **Commit what was reviewed.** After `ACCEPT`, the acceptance chain checks that the repository still matches the reviewed
  content fingerprint, runs a narrow gate, makes a local commit and verifies that the commit holds exactly the reviewed
  content. At any mismatch it stops with a one-line reason and leaves the state as it is for inspection; it never rolls
  back and never pushes.
- **The user keeps the hard-to-reverse decisions.** Push, deletion and live changes need the user's authority. Product and
  design decisions are the user's in standard mode (the user works the job with the agent); in autonomous mode (used
  when the user is away, or chosen while present) the main session makes them within the limits the user approved,
  records the reasoning and reports them.
- **State lives outside the model.** Work items, decisions and next steps are kept in a git-tracked task store; sessions
  keep only pointers and checkpoints, so work survives context resets and new sessions.
- **Policy on demand.** The source repository holds 22 policy topics and over 130 policy documents, which are not loaded
  up front. A hook knows which document an action needs (25 trigger entries): for a matched risky call it refuses once
  while that document is unread, and for others it adds a note. It is a reminder, not a guard: the rules apply whether or
  not it fires.
- **Measured, not assumed.** Model calls are booked in a cost ledger, claims in reports must come from a real
  measurement, and skill routing has its own eval set and a runner that keeps completed runs as comparable history.

## How a task flows

```mermaid
flowchart TD
    U[User] -->|goal, decisions, authority| M[Main session<br/>Claude]
    M -->|directive: scope, owned files,<br/>acceptance criteria| I[Implementer<br/>Codex by default]
    I -->|delivery + report| M
    M -->|fingerprint of the delivery| R[Independent reviewer<br/>the other model by default]
    R -->|FIX: findings| I
    R -->|ACCEPT| A[Acceptance chain<br/>fingerprint check, narrow gate,<br/>local commit, readback]
    A -->|commit made, or one-line stop reason| M
    M -->|push, deletion, live changes| U
    M <-->|state, decisions, next step| F[(Git-tracked<br/>task store)]
```

## Where the user stays in the loop

| Decision | Who decides |
| --- | --- |
| Architecture and technical choices inside approved scope | Main session, with an independent second opinion for important ones |
| Product and design decisions | The user in standard mode; in autonomous mode the main session, within the limits the user set, reporting them |
| Who implements and who reviews, and the commit and push authority | The user, at the start of each wave or session and again when the type of work changes |
| Opening the first review of a delivery | In standard mode, only after the user says `bitti` (done); autonomous mode has no such approval |
| Commit and push | Only with the user's authority for the current task; one repository has a written standing exception, and the user makes the commits in the task store and in agent memory |
| Deletion | User approval, except named cases such as an agent's own temporary files and worktrees, stage test data and duplicate tests |
| Live changes | Explicit user authority |
| Text shown to app users | The implementer may write it when the directive gives none; the user sees it at delivery and can change it |

## What is in this repository

| Path | What it is |
| --- | --- |
| [`claude/policy/core.md`](claude/policy/core.md) | Limits that apply to every agent in every mode: authority, stop words, evidence, reporting |
| [`claude/policy/main-core.md`](claude/policy/main-core.md) | The main session's rules for communication, measurement and where information lives |
| [`claude/policy/role-main-session/`](claude/policy/role-main-session/role-main-session.md) | What the main session decides and what it delegates |
| [`claude/policy/mode-standard.md`](claude/policy/mode-standard.md), [`mode-autonomous/`](claude/policy/mode-autonomous/mode-autonomous.md) | Working with the user present, and unattended work with its stop conditions |
| [`claude/policy/role-implementer/`](claude/policy/role-implementer/role-implementer.md), [`role-reviewer/`](claude/policy/role-reviewer/role-reviewer.md), [`role-researcher/`](claude/policy/role-researcher/role-researcher.md) | Role rules: write area, read-only limits, report and verdict formats |
| [`claude/plugin/fleet-policy/skills/`](claude/plugin/fleet-policy/skills) | Five of the 22 on-demand policy topics (review and closing, deletion, git, command forms, performance) |
| [`claude/agents/`](claude/agents) | Claude agent definitions; `mcp-supabase-stage.md` is a template whose stage-only Supabase MCP servers load only in a session or subagent started with that definition |
| [`claude/policy/triggers.json`](claude/policy/triggers.json), [`claude/hooks/policy-trigger.mjs`](claude/hooks/policy-trigger.mjs) | The trigger table and the hook that reminds an agent to read the rule before the action |
| [`claude/delegation/acceptance-chain.mjs`](claude/delegation/acceptance-chain.mjs) | From a review `ACCEPT` to a verified local commit of the reviewed content, or a one-line stop |
| [`claude/delegation/acceptance-fingerprint.sh`](claude/delegation/acceptance-fingerprint.sh), [`commit-group.sh`](claude/delegation/commit-group.sh) | Content fingerprint of a delivery, and the locked commit helper |
| [`api/consult.mjs`](api/consult.mjs) | A repository investigation agent on the Anthropic Messages API: native tool calling with read-only tools, several tool requests per turn (run in sequence), a turn budget, a schema-checked report, secret masking, prompt caching, key failover, crash-safe resume, and no blind resend of a paid request whose outcome is unknown |
| [`api/lib/translation-engine.mjs`](api/lib/translation-engine.mjs) | Multi-model translation jobs: Claude translates, an OpenAI model checks, Claude fixes flagged chunks, and a stronger model arbitrates what is still flagged and every high-risk chunk; batches, cost ledger, every step rerunnable |
| [`api/skill-routing-eval.mjs`](api/skill-routing-eval.mjs) | Scores skill routing (does the model pick the right policy topics for a request?) on Claude and OpenAI models and keeps completed runs as history to compare regressions |
| [`api/lib/core.mjs`](api/lib/core.mjs), [`scripts/measurements.mjs`](scripts/measurements.mjs) | Shared API plumbing: key slots, model fallback, cost ledger, schema-validated measurement records |
| [`packages/ai-models/`](packages/ai-models) | Model catalog with published tariffs, cost functions and a provider billing-error classifier |

## Running the tests

Requirements: Node.js 22 (tested on 22.23.3), git, ripgrep (`rg`), python3, bash and `shasum`.

```bash
npm install
npm test
```

Measured with an empty home directory, to simulate a machine without the author's other repositories: 207 tests,
205 passed, 0 failed, 2 skipped. The two skipped tests load the real skill catalog and eval corpus from the private skills
repository; they run when `SKILL_ROUTING_TEST_SKILLS_DIR` points to a checkout of it whose dependencies are installed. The suites exercise the real code paths with fake
API clients and temporary git repositories; no test calls a paid API.

A run with Node.js 26.13 did not finish the skill-routing eval suite within five minutes. The cause was not investigated;
use Node.js 22.

## What runs from this checkout

- **Runs here:** the test suites above.
- **Needs the author's environment:** the API tools read keys from `~/.secrets` and write their ledgers and job folders
  under `~/Projects`; the skill-routing runner also needs a checkout of the skills repository with its eval corpus and its
  own dependencies installed; the acceptance chain needs an app repository, the review records in the task store and
  `narrow-gate.sh` beside its own script (not included; the tests use a stub); the hook needs Claude Code's hook
  configuration and the full policy tree; the agent definitions are templates.
- **Links.** Documents link to topics and files that are not part of this snapshot; their paths assume the author's
  layout (repositories under `~/Projects`, the task store in `~/Projects/follow-ups`).

## Notes on this snapshot

- **Removed.** Agent memory, machine addresses, account details, real usage measurements and the per-app stage
  connectors (`claude/agents/mcp-supabase-stage.md` shows one placeholder line). Tokens were never stored in the
  repository; the agent definitions read them from environment variables. The apps' names and connector names in
  test inputs and examples were replaced by placeholders.
- **Turkish text.** The harness works in English except for the conversation with the user. A few Turkish words remain
  on purpose: the user's command words the rules react to, such as `dur` (stop) and `bitti` (done), and
  `claude/delegation/fixtures/commit-group-base-776f56f.sh`, a frozen earlier version of the commit helper whose behaviour
  two tests compare against.
- **Changes from the source repository.** The model catalog is included as a workspace package instead of being installed
  from a private registry, four measurement schemas are included under `measurements/schemas/`, the acceptance-chain
  tests read their baseline from the fixture above instead of the source repository's history, and two skill-routing
  tests skip when the skills repository is absent.

Shared for review. All rights reserved.
