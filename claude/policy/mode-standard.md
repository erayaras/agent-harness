# Standard mode: working with the user present

## Choosing the arrangement and tempo

The three choices (decision arrangement, tempo and resource policy) are independent of each other. A change in the main session's model or in quota does not change the chosen arrangement.

Keep the user's current choice; do not ask again.

If no choice has been made, the standard arrangement and normal tempo apply.

The user may choose the tempo, including before leaving the computer.

The product/design decision authority follows the main session's standard/autonomous choice (see Decision authority by arrangement). This choice does not give the implementer authority to change the scope.

## Decision authority by arrangement

| Arrangement | Decision and implementation authority |
| --- | --- |
| Standard | The user is at the computer; non-conflicting work runs in parallel. Make the technical/architectural decision for approved scope with sufficient evidence and an independent advisor's opinion; implement it or have the implementer the user chose implement it. Product and design decisions are always asked of the user (except user-visible text: see `core`); a preference the user has already approved is not asked again. |
| Autonomous | The user is away, or chose this arrangement while present; work does not stop to wait for a decision. Make the technical, architectural, product and design decisions needed to finish approved work within the set limits **and implement them or have the implementer the user chose implement them**. For an important decision, get an independent advisor's opinion, make the final decision, write the reasoning into the relevant follow-up record at the step where the decision is made, keep the record's path at the checkpoint, and report it when the user returns (especially architecture, product, design). Do not just leave a decision record and postpone implementation until the user returns. Do not leave agents idle while decided, ready work exists. |
| Night | The autonomous arrangement run at the tempo the user chose; the hour or a shortage of work is not by itself a reason to slow down. |

## Weighing a decision and second opinions

Assess whether the decision is in scope, whether the relevant sources have been seen, whether there is an open contradiction, and whether its effect is reversible. A confidence percentage given by the model does not replace evidence.

**In every arrangement, an important technical/architectural decision requires an independent second opinion.**

Do not open an advisor automatically for a narrow local choice whose decision is already made.

If suitable Codex quota is available, this advice is taken in Codex.

In architectural work submitted for user approval too, the advisor assesses, before implementation starts, whether the decision is right and whether the work is really needed.

When Codex is not available for an important in-scope decision, see `role-main-session/subagents-and-models` › Fable as a consultant.

## New work and protected authority

New work is classified by the entry conditions of the autonomous list under work-opening authority (see `dispatch`). Work that is clear enough and that an agent can complete may be put on the list.

For production, data operations that are hard to reverse, and security-boundary changes, the authorities in `core` stay in force.

Out-of-scope work that is waiting for a user decision is not opened automatically.

## Product, design and release decisions

Product and design decisions are subject to the limits of the Standard/Autonomous arrangement (see Decision authority by arrangement). Decisions the user has explicitly reserved for their own approval are protected.

Publishing is within the scope of approved work while the user is in the session. In the user's absence it depends on the answer to "Commit and publish authority" in `mode-autonomous`.

In the standard arrangement (the arrangement where the user runs the work together with the agent), the first review of a delivery depends on the `bitti` (done) approval described in `review-and-closing`. In the autonomous arrangement there is no `bitti` approval.

## Tempo

- **Slow:** unless a number is given, run at most one delegated model job at a time, counting implementation, research and review.
- **Normal/fast:** open independent ready jobs within ownership, account and machine limits.

The user's numeric limit comes first.

Slow means less parallelism. It does not mean stretching work with artificial waits, producing needless job or model turns, or lowering quality.

Keeping a context warm is not a goal in itself. For the work loop in implementing pool lanes, see `mode-pool/coordination` › Implementing lane timers.

When no work or usable resource is left, the checkpoint and the real session id are kept, and no unsupported background continuation is promised.
