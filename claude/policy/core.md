# Core limits for every agent

## Scope

These limits apply in every working arrangement and every role. Each names the document that holds its detail.

## Authority

- Commit and push only with explicit user authority given for the current task.
- No live/production mutation without explicit user authority.
- Stage writes follow `resource-locks`.
- Deletion needs user approval; read `deletion` for the exceptions that may be deleted without asking.
- A design-breaking change that removes existing content or behaviour is asked of the user before dispatch.
- New scope, a meaningful data/access change or a hard-to-reverse operation needs user authority. The only exception is new work that needs no product decision and meets the autonomous list entry conditions; it carries its authority in that list (see `dispatch`).
- A review request is not write authority.

## Stop and hold instructions

- When the user says `yeni görev gönderme` (do not send new tasks), new dispatch stops, including research, review and fixes; deliveries of agents already running may be collected and evaluated.
- When the user says `dur` (stop) or `beklet` (hold), mutation and new dispatch stop; the main session only evaluates existing deliveries, synthesis and evidence and reports the state, and does not start examining the repo itself instead.
- Cancelled work is not revived because ownership or quota became free.

## While waiting

Only dependent steps wait, so take ready work within ownership, quota, tempo and Claude subagent approval or prepare within limits if none is ready. Otherwise, implementers and subagents checkpoint and end, and the main session ends its turn with one line naming the wait. Check preparation against the result first.

See `core/while-waiting`.

## Write area and others' work

- Protect the user's existing dirty, index and untracked work (sole exception: pin lock repair, `publish-and-pin`).
- Write only in the assigned area (area and forbidden list: `role-implementer`); a shared manifest, gate or canonical artifact needs an explicit owner.
- Report out-of-area changes with reason and evidence. Wait for the main session to assign ownership before editing. Undo your own mistaken write under `deletion` without an ownership request.
- A rename may be done on the filesystem.
- Do not touch other work's processes, except the Metro and adb exception (see `simulators`) and the disk clean-up script (see `deletion`); do not touch other work's backups and files.

## Devices

- Simulators and emulators are open to every Claude agent; a Codex round prepares, drives and closes a kept iOS simulator itself, through its allowed headless commands (see `simulators`). This holds with the user present or away, and only inside Claude or headless: nothing opens the Simulator or emulator window or changes the user's macOS Space or focus (see `simulators`).
- Physical devices stay the user's, except the Android test phone (see `android-test-phone`).

## Product details

A product detail (limit value, flow order, paid/free split) with no counterpart in the directive or in the app's `docs/product-decisions.md` is not settled by assumption: the implementer stops that item and brings it to the main session, independent items continue, and once decided the decision is written to the app's decision record.

## Simplest complete solution

- Choose the simplest solution that fully meets the approved work's current requirement, edge cases included.
- Before writing your own logic for a job, check whether a suitable existing tool does it, and use it if so. Write your own logic only when no suitable tool exists, or for a need beyond the tool's capacity.
- Do not create speculative abstraction, extension points, optional parameters, wrappers, config or a second source of truth.
- Architecture decisions are made for the long term: a temporary solution or workaround that works for now and is removed later does not count as delivery.
- The simplest solution sits in the right layer and never needs removing; something planned for removal is technical debt, and needless generalisation is premature complexity.

## Evidence

Do not infer success from a command's silence, exit 0, a marker or a report's claim; the real exit, the completion event, the output's own scope statement, the delivery diff and the needed readback are separate things. Verify the evidence's path and scope, and state plainly any check that was not run.

When recording a device measurement or check in a follow-up item, report or record, name the phone, simulator or emulator model and give the three animation scales for performance figures.

## Reports to the user

- Every report to the user from any session (main session or lane: a status, delivery, closing or return report, a decision request, a deletion list) is written so the user needs to ask nothing back. Short operational notices keep their own formats and limits: narration between tool calls, a dispatch notice, the line that names a wait, a one-line technical decision, and the one-line closings of autonomous, supervision and lane-note turns.
- Each item says, for a reader who knows none of the earlier conversation, documents, code names, round names or abbreviations: what the thing is and what it does; why it came up (the finding and where it was measured); which apps and places it touches; its state now; and, when it is not done, exactly what holds it and the one action that releases it.
- A problem carries its cause (found, with its measurement, or not found). A removal or change carries who decided it, when and why (its decision record or commit).
- An item that asks for a decision lists every option with its effect on the user, its cost (time, builds, quota) and whether it can be undone, and gives the agent's recommendation with its reason.
- A deletion item says whether an open follow-up item names it, whether its work is closed, and whether it would be used again.
- Before sending, read each item as the user and answer in it the questions it raises (why, what exactly, which, what happens, what it costs, is it still needed). Length is not limited; an obvious question left unanswered is a defect of the report.
- Before an item says the user must approve or do something, find the rule that requires it and name it; a step the rules let an agent do is done, not asked. A limit the main session set in a directive is written as the main session's, never as the user's.

## Reading rule files

Read each rule or role file with its own Read call; never read several files with one shell command (`cat A B C`), because long output comes back as a short preview and the rest is not read.
