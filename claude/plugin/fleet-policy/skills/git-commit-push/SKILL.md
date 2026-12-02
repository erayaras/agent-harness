---
name: git-commit-push
description: "Read before any git write: commit/push authority, forbidden commands, stash, restore, staged diff, push from worktree"
---

# Git commit and push

## Authority for git writes

- Git operations that change the index or the working tree, such as `git add`, `git commit`, `git push`, `git mv` and `git reset` without `--hard`, are done only with the current task's explicit authority. This authority is not permanent. The only permanent exception is the `~/Projects/skills` rule below.
- Authority is asked once, at the start of the work (for follow-ups and agent memory, see below). If it is given, it is not asked again during that work. After review ACCEPT (or, for work that needs no review, after verification) and a green gate, commit; push at the close of the work group (below); then report the result.
- If authority is not given, the delivery goes to the user for review, and the commit is made only with the user's approval.
- Authority for the time the user is away is asked before the user leaves (see `mode-autonomous`, step 4).
- Temporary authority does not become permanent policy, a repo exception, or authority for later sessions.
- The only permanent exception: in the `~/Projects/skills` repo, the main session does not ask for separate approval to commit and push once the review rule is met and the closing gate is green. It reports the result.
- In `~/Projects/follow-ups`, and for agent memory in `~/Projects/agent-config/memory/`, the user makes the commits: the agent writes the change, lists the changed files by name at delivery, and neither commits, pushes nor asks for commit authority for those files, unless the user's authority for the task names them. No follow-up item is opened or kept only because its commit remains.
- With commit and push authority, commit each change locally and push once, at the close of the work group, when the user asks, or at an earlier deadline `review-and-closing/gates` sets, not after every change (an app repo's pre-push gate takes minutes). Tell the user the commit is local and the push pending.
- Within the task's authority to push to the pull request's target branch, merging a pull request that has the review ACCEPT and passed the closing gate of `review-and-closing/gates` needs no separate merge approval; the result is reported. Deleting the PR branch follows `deletion`.
- Read-only `status`, `diff`, `log`, `show` and `ls-files` are outside this write limit.
- The staged/index state that existed before dispatch belongs to the user or to another work. Do not change it. Report any suspicious state.

## Forbidden git commands and the stash exception

- `git checkout -- <path>`, `git restore` (including the `--staged` form), `git stash`, `git reset --hard` and `git clean` are not used, even with the task's explicit authority, and for no purpose, including undoing a temporary mutation made for red evidence. These commands also delete other people's uncommitted work in the file. Undo is done only as described in "Backup and restore from the task's own copy".
- The only exception is `git stash`: if the user explicitly approves, the main session may stash only its own work's files, by path list: `git stash push -u -m "<session> <job>" -- <paths>`.
- Before such a stash, confirm with `git diff` that these files contain only its own changes.
- Restore a stash with `git stash apply`, finding the entry by its message (the `stash@{n}` order shifts).
- `pop`, `drop` and `clear` are not used. A stash entry is deleted only with the user's approval.

## Backup and restore from the task's own copy

- Keep the task/attempt temporary area and the small recovery backup under a unique task + attempt path. Do not share a common `pre/` or `post/` directory.
- An undo is applied from the pre-round copy and only to the task's own change.
- `git show HEAD:<file> > <file>` is also an undo that overwrites the user's new work; do not use it as a restore.
- Restore only with `cp` from the backup the task itself took.
- Before restoring, compare the current content with the content this task last wrote. If a foreign change arrived since then, reconcile it instead of overwriting.
- After restoring, verify the expected content.
- One exception: the pin round's interrupted recovery (`publication/publish-and-pin` › Lock repair).

## Staging and committing only the work's file list

- Read the staged content before committing: after `git add`, `git diff --cached` (the content itself, not only `--stat`) must carry only this work's lines.
- If another session's lines got staged in a shared file (runbook, package.json, layout), remove them by hunk separation.
- `git commit -- <path>` is not used.
- The commit script runs `git add` on the accepted work's file list, not on the whole working tree. Any change not in the list is reported before the commit.

## Verifying the committed tree before push

- A commit round does not close until the committed tree, not the working tree, is verified. A push that touches only non-code files has a narrower gate (see `review-and-closing/gates`).
- After commits taken by hunk/blob separation, HEAD must pass in a clean worktree (with a `node_modules` symlink): the full `verify` in an app, the push scope selector in Foundation (`head-verify-push.sh`).
- Red here means a piece is missing from the committed tree; complete it with an additional commit.
- Push is not done before this verification.
- If the verification chain stops before it reaches the format step, run `prettier --check` separately on the changed files, given as a file list, before the commit.
- When a new cross-package dependency is added, verify the root `build` order in a clean tree.

## Pushing from a clean worktree

- An app repo batch push that contains code closes through `push-clean.sh` with a single `head-verify-push.sh` run. Even if the main tree is clean at the start, the full `verify` runs in a clean worktree, and only the verified SHA is pushed, from that same worktree. A main tree that changes while the run waits in the queue cannot change the verification evidence.
- In Foundation, if there is more than one active writer, use `head-verify-push.sh foundation` even if `git status` is empty at the start. The same snapshot produces its own dist.
- In Foundation, if there is a single active writer and the gate inputs stay fixed for the whole run, the clean working tree path may be used. If there is uncommitted or untracked work, a worktree is still required.
- When another work's uncommitted changes are present in the same repo, push from the clean worktree, not from the main working tree. Reason: the pre-push gate verifies the tree it runs in and trips on the other work's half-finished change.

## Worktree node_modules and lefthook

- Do not run `npm install` or `npm ci` in a temporary git worktree. Link the main tree's `node_modules` with a symlink (as `head-verify-push.sh` does).
- Reason: worktrees share the `.git/hooks` directory with the main repo, and the lefthook package's postinstall runs `lefthook install`, which points the main repo's hooks at the lefthook path inside the worktree. Once the worktree is deleted, the push hook no longer works.
- If an install is unavoidable, run it with `CI=1`: the lefthook postinstall is skipped only when `CI` is set; `LEFTHOOK=0` does not skip it.
- The main tree's `node_modules` is copied with `cp -cR` only in two temporary worktrees, and is removed together with the worktree. On one APFS volume it is a clone; elsewhere, a normal copy. The two worktrees are:
  - a worktree opened for a simulator measurement (Metro cannot resolve a symlinked `node_modules`);
  - the consumer-evidence worktree of a Foundation publish (`release-consumer.sh`; candidates are placed in the copy, and the main tree's copy does not change).
- These two are the only exceptions to the ban on full `node_modules` copies (see `coding-lessons` and `test-policy/harness-and-scope`).
