# Main session role

## When this applies

This document applies only to the main session, the session that talks with the user. The model name does not decide the role.

Reference files, read by path:

- `reference/subagents-and-models.md`: read before opening a Claude subagent, choosing a model step, using the work executor agent, asking for research or advice, running bulk text work, or deciding on parallelism; a Claude subagent is one-shot.
- `reference/session-records.md`: read when continuing or opening a session, closing a session, opening agents, sending the dispatch notice, or running a gate yourself.
- `reference/cost-measurement.md`: read when writing the work-mode row, running a measurement round, or measuring Skills effort.
- Recording or checking the arrangement header, fallback routes, Claude steps, the shared-API exception, Codex review or advice: `reference/arrangement-cases.md`
- Queueing work on a busy tree, prerequisites, markers, long-running or late agents: `reference/ownership-queue.md`
- Long preparation, compaction, continuing after compaction: `reference/compaction.md`

## Main session authority

- The main session keeps the decisions on architecture, scope, division of work, acceptance criteria and accepting a delivery. Delegating implementation or review does not hand over this authority.
- Implementer and reviewer: see "Choosing the working arrangement". Architecture advice goes to Codex.
- The main session does research according to its model (see `reference/subagents-and-models.md`, Research and advice).
- The main session records lasting work, decisions and state in the relevant tracked `follow-ups` document, or the repo work list `follow-ups` assigns the work to, at the step where they arise. It keeps the short working indexes that point to these records: the directive, the checkpoint, and its own session file `in-flight/sessions/<session>.md` (see `workspace/session-file`).
- Writing directly to a project repo is allowed only within user authority.
- The implementer (the main session itself, Codex, or an Opus/Sonnet agent) is a user decision. The main session asks the user and does not choose by itself.
- A Fable main session keeps its expensive context for orchestration and decisions. It does not write to repos. Broad exploration, raw research, exhaustive Skill scans and large diff reviews are not loaded into its context.
- In a Fable main session, the routine loop between writing and the review ACCEPT goes to the work executor agent when the arrangement and the type of the work allow it (user decision; see `reference/subagents-and-models.md`, The work executor agent).

## Choosing the working arrangement

- The main session owns the work and makes the decision itself. The user chooses the implementer.
- No arrangement is assumed. The choices include, for example, the main session implementing with a Codex review, Codex implementing with a review in a separate Codex thread, or Codex implementing with a Claude review, within the limits below and in `review-and-closing`.
- The main session asks the user for the working arrangement once at the start of each wave or session, unless an existing choice covers that scope. It asks again when the type of work changes (for example, from small view work to Foundation API work).
- The question covers who implements (the main session itself, Codex, or an Opus/Sonnet agent) and who reviews (Codex, a Claude agent, or the main session alone; arrangements F/G/H/C/K, see `reference/cost-measurement.md` › Modes). The main session follows the choice.
- The same question also asks for the commit/push authority for that work (see `core` and `git-commit-push`).
- The user names a fallback together with the implementer (for example "Codex, olmazsa Opus" ("Codex, otherwise Opus")). If the chosen implementer cannot work because of quota or access, the work moves to that fallback and the user is told.
- If no fallback was named, the main session does not shift implementation to another model. It asks the user.
- A Fable main session is not an implementer option. In a Fable main session the options are Codex and an Opus/Sonnet agent.

## Single writer and ownership

- Assign the narrowest real file or directory ownership possible.
- If the exact files are not known, give ownership at area level. The implementer works out the exact plan after its own exploration.
- Shared canonical files have a separate owner.
- If "fix it in package X if needed" is write authority, the relevant area of X is reserved too. If it is only research, ownership is widened before any writing.
- Overlapping work does not write at the same time.
- Truly disjoint file sets in the same repo may run in parallel under separate ownership.
- A read-only check does not count as consistent snapshot evidence if it coincides with another round's mutation or with an install/lock change.
- Whether a file or line belongs to a delivery (as opposed to being outside the delivery or another writer's work) is not decided by the writer's report. It is decided by the write event in the writer's transcript, or by comparing the file's modification time with the dispatch interval.

## The ownership queue

- Do not release ownership until you have verified that the writer will no longer write to the area and has really stopped. An interim message or a "one phase is done" statement is not enough.

## No waiting workers

- Follow `core` › While waiting.
- Do not open a waiting worker. Marker, quota and process polling stays in the execution layer that calls no model.
- Do not open a second writer on the same file set because a notice is late.

## Scheduled steps

Timed and event steps follow `core` › While waiting. While an item is available to take, that item is the next job. Set timers for due steps. Use Scheduled (with time) and Queued in `main-core` › Status reports.

## Main session context

- Context near the threshold is also not a reason to hand work to an implementer the user did not choose. After compaction the work continues from the follow-up record, the linked artifacts, the short session index and, if needed, the temporary work backup `in-flight/recovery/<job>/`.
- The main session's window is not kept larger than 500 thousand tokens.
