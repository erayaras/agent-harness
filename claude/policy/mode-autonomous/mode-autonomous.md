# Autonomous work while the user is away

## When to read this

This document is not loaded automatically. It is one of the main session's mode documents (see `role-main-session`).

The main session must read `~/Projects/agent-config/claude/policy/mode-autonomous/mode-autonomous.md` (this document) in two cases:

- when the user says they are leaving;
- while working autonomously, before deciding to stop.

This document holds the five steps before the user leaves, the list of valid blockers and the stop condition.

If the session is summarised (compaction) while autonomous work is running, read the same file again. The watcher and timer obligations continue.

Two section names in this document are kept by their Turkish names:

- "Directive method" is now in `dispatch/directive`.
- "Decision authority by arrangement" is now in `mode-standard`.

## Detail

- When the user says they are leaving, and when setting up, checking or re-arming the watcher and timer (also after compaction): `reference/leave-steps.md`
- When the user returns and the return report is due, or for the measured reason behind the status-message limit: `reference/reporting.md`

## Stopping, holding or narrowing needs a written basis

- Autonomous work follows "Stop condition" below.
- A session that has not entered quota closing must not write a closing summary while ready work remains.
- In quota closing, no new independent work is taken. The dependent steps of work already started are brought to a result.
- The main session must not set a stop, wait or narrowing condition that is not in the rules.
- Every decision that stops, holds or shrinks work must be tied to a written basis. The valid bases are:
  - a blocker in "Stop condition";
  - the user's explicit instruction;
  - a wait that a rule explicitly requires: an ownership or area request, a lock, a review or gate precondition, or a threshold written in a rule.
- Write the basis by name, together with the decision, into the related follow-up record. The session file holds the short status and the record's path.
- A precaution whose basis cannot be shown is not applied.

## Five steps before the user leaves

Before the user leaves, the main session completes these five steps and tells the user, as a numbered list, that they are complete. While any one is missing, autonomous work does not count as started.

## Supervision by another main session

If the user wants the autonomous work supervised by another main session, the supervisor session is set up according to `mode-autonomous-supervision`. The executor then sends its decision questions to the supervisor.

## No status messages while the user is away

- In autonomous work, the main session processes an agent or command finish, updates the follow-up record and the session file, opens the next work, and closes the round without writing a status summary to the user.
- The closing text of an ordinary intermediate round is at most one line. The return report and mandatory closing reports are outside this limit.
- The harness reminder to say in a few words what you are doing is answered in one line (what is running, what is next), never with a status summary.
- Finishes are processed together, unless the result of another finish is awaited.
- A status summary is written only when the user asks, when the user returns, and on an event that needs a phone notification. Notifications and reports that other rules make mandatory at that moment are kept.
- The dispatch notice (see `role-main-session/session-records`, including the exception for the work executor's review rounds) and the record obligations do not change.

## A message is not a return

- A message the user sends during autonomous work is not a return. Answer it and carry out its instruction; what the message does not change stays as it was: the autonomous arrangement, the watchers and timer (closed only as `reference/leave-steps.md` says) and the commit/push authority already given.
- The return starts only when the user explicitly says they are back (for example "I'm back"). Steps set aside for the return (for example a Foundation publish) wait for it.

## Stop condition

Stop taking new independent work when:

- no item remains in the autonomous source (`todo-autonomous.md`, or the autonomous sections of the console or workstation session's own work list; see `reference/leave-steps.md`);
- every remaining item has a measured blocker (the `- **Blocker:**` field); or
- the used share of the relevant Claude quota reaches 98% and the session enters quota closing.

At 98%, started work and the dependent steps needed for acceptance and closing are completed with the existing authority, models and roles. Then the current closing and clean-up apply (see `quota`, percentages and the start decision; in a pool, `mode-pool/closing`).

Quota closing is included in the closing exception of the release window.

Valid work blockers:

- a physical device other than a reachable Android test phone is needed (`android-test-phone`), or a simulator check that cannot run without the Simulator window (see `simulators`);
- a secret value or account step that the user must enter is needed;
- it touches live;
- it contains a deletion that `deletion` puts under the approval rule, or a change that removes existing content or behaviour, that has not been approved;
- free disk or memory stays below the native build start threshold and clean-up is not enough (`native-build`);
- an acceptance the user has specifically tied to their own approval;
- no suitable authorised quota route remains, by current measurement, for the chosen role or implementer; a real quota refusal or actual exhaustion (`quota`; unknown and exhausted are recorded separately); or, while Codex cannot be used, there is no user approval for a Claude subagent (see `role-main-session/subagents-and-models`);
- a command form that has had no pre-run is needed, and the work cannot run with the ready scripts.

Further rules:

- Quota closing is the same in orchestration and in the shared implementer layout. Only the sessions that share the relevant quota drop new independent work; authorised independent work on other accounts continues.
- A closing orchestrator brings its own open work to a result, or records a hand-over that a named receiver has accepted. It does not leave work without an owner.
- The context percentage is not a reason to stop, nor to change the implementer the user chose.
- The size of the work, its risk, a time estimate and a verdict of "needs a separate round" are not reasons to stop or park. Large work is split into parts and continued.
- A session that has not entered quota closing does not write a closing summary and does not ask for commit approval while there is ready work it can take with its authority. An intermediate status message does not stop the work.
