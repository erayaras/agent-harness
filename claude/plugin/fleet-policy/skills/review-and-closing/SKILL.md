---
name: review-and-closing
description: "Read when choosing advisor or review, opening a review, verifying findings, closing a repo batch or saying ready"
---

# Review and closing

## Advisor, review or neither: decided up front

For every job, the main session decides up front what needs an advisor and what needs a review, and tells the user.

**Advisor (Codex) needed:**
- a technical or architecture decision with more than one reasonable option;
- Foundation public API or release impact;
- work that changes the ownership or shared contract of more than one app or package;
- a data/schema, security/authority, identity, subscription or payment flow decision;
- a hard-to-reverse operation;
- a decision the main session is unsure of;
- work that writes a static check rule (lint rule, SQL or source-text check, gate rule) or a security boundary rule. For this work the design goes to the advisor before the first write (claim boundary, state model, escape classes); a fifth review round is not awaited.
- Work that brings a lifetime invariant ("nothing starts after removal", cancellation, closing order) is the same class: the design goes to the advisor before the first write, the invariant is set at the port call that starts the side effect, and the sweep follows those port calls, not `await` points.

Who advises when Codex is unavailable: `role-main-session/subagents-and-models` › Fable as a consultant.

**Review (chosen reviewer) needed:** every code change, however small (except the verified small change below): logic, data flow, behaviour, appearance and user text; new or changed tests; SQL, Edge, stage changes; Foundation source code to be published; refactors.

**Neither needed:** non-code changes (comments, formatting, documents, including the app repo runbook, `docs/product-decisions.md` and post-live `docs/design-changes.md`, whichever session wrote them; recording a product decision does not turn the document into code), explanatory text that carries no behaviour, follow-up file edits; and mechanical outputs that carry no behaviour (version bump, dependent range widening, pin, lock and generated files; verified by heavy gates and read-back). The main session then does a narrow verification of the changed scope and writes one line at delivery: "review not needed: <reason>". Commit and the later full gate/push order stay as in `reference/gates.md` (narrow gate at commit, full gate per batch); the absence of review does not require a full `verify` before commit. Agent policy text falls here, but a policy change that brings a new rule is subject to the conflict check (see `rule-change`).

**No review (verified small change):** all of these must hold: the change is tool or config code, not product code (script, install list, agent or harness setting); it adds, removes or changes a single value or one list item and brings no new branch, condition or error path; the main session observed its effect directly by running it; it touches no security, authority, deletion, identity, payment or live. Write at delivery: "no review needed: verified small change — <observation>".

If unsure, ask for a review.

When no permitted reviewer capacity exists, that job waits for review and other ready work may proceed; it is not accepted without review. The main session reading its own change is not an independent review; if the user explicitly chooses the main session as reviewer, record it as an exception.

## When a review is opened

- No review before the work is done: review is sent only to a complete delivery. Reviewing work with an open decision, ongoing implementation or, in standard mode, a visible change the user has not yet looked at makes the same review repeat after the change.
- The `bitti` (done) approval depends on the working mode, not on whether the user is present (user decision).
- Standard mode (user works the job with the agent): the user reviews first and decides the work is done; review opens only with the user's explicit `bitti` (done). The main session does not open it without asking, even if it sees the work as ready. This approval covers the delivery's first review and its fix and re-review rounds; if the scope widens, ask again.
- Autonomous mode has no `bitti` (done) approval, even when the user is at the computer and chose this mode. Rules saying "re-evaluate ready reviews at every finish" apply to approved deliveries and to autonomous work.
- If scope changes while a review is open, the review is stopped and reopened when the work is complete.

## Saying "ready"

- When telling the user "ready", narrow verification and follow-up clean-up must be finished; a pending full gate/publish/push and who closes it are written separately.
- Commit/push is done with the current task authority; without authority it is presented for review.

## Reference files

- `reference/gates.md`: read when running the narrow, full, heavy, early or night gate, or handling a red full gate.
- `reference/acceptance-chain.md`: read when taking app work from ACCEPT to commit.
- `reference/review-directive.md`: read when writing a review directive, choosing review layout and depth, handling a fifth round with findings, screen fine-tuning, or writing the closing report.
- Fully specified mechanical work and whether it gets review: `reference/mechanical.md`
- Verifying review findings before fixing them: `reference/findings.md`
- Autonomous-mode completeness check and unclassified differences before review: `reference/review-opening.md`
- Commit, push and closing scripts, red closing steps: `reference/closing.md`
