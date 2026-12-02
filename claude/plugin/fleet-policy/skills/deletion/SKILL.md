---
name: deletion
description: "Read before deleting any file, record, stage data, memory, worktree, branch or cache: approval rule, exceptions"
---

# Deletion

## The approval rule

- Nothing is deleted without user approval. This includes files, records, live DB data, memory, in-flight evidence and backups.
- Removals that follow naturally from an approved cut-over and can be restored from git (a file, symbol or key left without references) come with the approval of that scope. They must be listed by name in the directive.
- If a deletion is needed that is not on that list, the implementer stops and reports the list.
- Any other deletion of data outside git needs separate approval every time.
- This rule is written in every Codex/Claude directive.

## Exceptions: deletion without asking

Only the classes below may be deleted without asking for approval. Each reference file holds the exact conditions.

| Exception class | Read |
|---|---|
| Temporary in-flight files of closed work | `reference/in-flight.md` |
| Artifact files of an item removed from the follow-ups that no other open work uses | `reference/in-flight.md` |
| A temporary git worktree that an agent or session opened for the work | `reference/worktrees-and-branches.md` |
| Scratchpad files of old sessions that have no running process left | `reference/in-flight.md` |
| The main session's rehearsal worktree in its own scratchpad, once the real run is pushed | `reference/worktrees-and-branches.md` |
| A local branch not checked out in a worktree whose commits are all on the main branch, that the agent opened itself, or (another session's) whose patches are on main or whose remaining content main replaced | `reference/worktrees-and-branches.md` |
| Orphan agent output leftovers | `reference/in-flight.md` |
| A file or folder an agent created by mistake outside its work paths | `reference/in-flight.md` |
| An in-flight artifact/recovery folder whose work is finished and that no document mentions; an empty folder under in-flight | `reference/in-flight.md` |
| A duplicate test | `reference/in-flight.md` |
| Stage data (accounts, auth sessions, records, files) the work needs to change or remove | `reference/data-and-caches.md` |
| Local data of apps on the simulator and of fleet apps on the Android test phone | `reference/data-and-caches.md` |
| A temporary file an agent put on the phone, simulator or emulator for a check (`simulators`) | `reference/data-and-caches.md` |
| A previous build in the native build cache that a newer build of the same app and profile replaced | `reference/data-and-caches.md` |
| The Foundation install receipt that `foundation-setup.sh` renews on every run | `reference/data-and-caches.md` |
| `daily-cleanup.sh` when the disk is full | `reference/data-and-caches.md` |

## Reference files

- `reference/worktrees-and-branches.md`: read when removing an agent or session worktree (including a rehearsal worktree or an old draft of the same work) or a local git branch.
- `reference/in-flight.md`: read when removing in-flight files, item artifacts, scratchpads, orphan output, mistaken files or folders, empty folders, or tests within the implementer's deletion scope.
- `reference/data-and-caches.md`: read when changing or removing stage data, device app data or temporary files on devices, running disk clean-up, or touching the build cache, the install receipt or Homebrew autoremove.
- `reference/documents.md`: read before deleting or moving a document or renaming a section.
