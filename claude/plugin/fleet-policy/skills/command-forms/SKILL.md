---
name: command-forms
description: "Read before a non-trivial shell command: permission-prompt forms, file writes, zsh, rg, JSON edits, script swaps"
---

# Command forms and tool pitfalls

## Command forms that open a permission prompt

- Never use a command form that can open a permission prompt, in any role, whether or not the user is in the session. A subagent does not know the user is away. While the prompt is open the session stops, and finish notifications and timers are not processed.
- This limit applies equally to the main session.
- Do not write any of these:
  - a compound command inside `bash -c`/`sh -c`;
  - a command chain with `xargs`;
  - inline `rm`/`rmdir`.
- Write a multi-step command into a script file under the persistence rule (see `workspace`). Run `chmod +x` on it and run it as a single command. Give this script to `locked-run.sh` as its command.
- The scratchpad is only for a one-off helper whose loss costs no work. Write a script that will be reused into the relevant repo the first time it is needed.
- Do not delete with a variable path in an inline command (`rm -f $DIR/$NAME`).
- Run deletion, continuation and account-moving steps from a script file. In that script, guard the path against an empty variable (`${DIR:?}`).
- In autonomous work, do not use a command form that has not been tried before.
- Implementers and reviewers do not set up a lock with an inline `bash -c` loop. Nested shell text cannot pass the permission check and opens an approval prompt.

## Writing file contents

- Write a new file, and a hand edit of one file, with the file write tool (Write/Edit).
- A mechanical bulk change over many files (an exact-pair find and replace) may run as a script: a script file, or one short inline `python3`, `sed` or `perl` call.
- Do not write any of these:
  - a shell function definition (`f(){ …; }`);
  - a heredoc with `$` expansion;
  - a command that combines several variable assignments in one call.

## Working directory, scripts and prompts

- Run a command in the correct package cwd, using an existing script.
- Check the effect of Deno/npm on lock files and output.
- After the command, inspect any unexpected tracked or untracked differences.
- Pass a prompt in a form the shell does not interpret: argv, stdin or a UTF-8 file. Backticks and `$` are kept as text, and no characters are forbidden.
- Watch a background job with the existing harness that reports the real process and lifecycle result.
- Do not take shell list splitting or an assumed marker as proof that the job finished.

## Checking inputs before delete, sync or generation

- Before a delete, sync or generation step, verify the required sources and the target's expected starting state.
- Do not treat a missing source as empty input and then clean the target.
- If an installed file outside the repo differs from its source, do not overwrite it until you know who owns the difference.
- A dry run does not write. It may still fail on invalid input or a plan that cannot be applied.
- Do not run a command with side effects from a document without authority just to prove the example.
- A generator script that reads its input from the same path as its output must copy the input to a fixed backup before the writing step and read only from that backup. Otherwise, on a re-run it takes its own output as input.

## File lists for writing commands

- Do not run a writing command that takes a file list (`eslint --fix`, `prettier --write`) when the list is empty. An empty list spreads the command over the whole project.
- Do not write the format script's file list by hand. Generate it from the delivery diff (`git status`/`git diff --name-only`).
- Leave a worktree's generated `node_modules` symlink out of a file list passed to a writing command: a `node_modules/` ignore pattern does not match a symlink, so `git status` may list it as untracked. The empty-list check above applies after this filter.

## Replacing a running script

- Never write the new version of a script that may be running over the same file (`cp`, `>` redirection, or any program that opens the file in write mode). This covers the shared `~/.claude/delegation/` scripts, SwiftBar plugins and launchd jobs.
- The reason: bash keeps reading from the file at its byte position while the script runs. In a file rewritten in place, it runs a half line and the new version's commands.
- Write the new version to a separate file next to the permanent source file. Then move it into place with `mv` on the same volume. The running copy finishes the old version.
- Update deployed copies from this permanent source in the same way.
- Do not keep the only hand-written copy of the new version in the scratchpad.
- For a file reached through a symbolic link, do the move on the real file the link points to, and keep the link itself.
- Do not rely on the Edit/Write tool for a script that may be running (lesson in `lessons`): write the new version beside it with Write, then `mv` it into place.

## zsh word splitting

- Run a shell loop over a variable that holds a space-separated list in zsh with `${=x}`, or put it in a script file. zsh does not split an unquoted variable into words, so the loop runs once with a single item.
- Do not run the loop inside `bash -c`: a compound command inside `bash -c`/`sh -c` opens a permission prompt (see "Command forms that open a permission prompt").

## ripgrep flags

- In ripgrep, `-r` means `--replace` and `-L` means `--follow`.
- Recursion is the default, and `--files-without-match` has no short flag.
- If you write these flags from grep habit, the output breaks without an error.
- In an npm workspace repo (Foundation), look for nested package copies under `packages/*/node_modules`. Scanning the root `node_modules` misses them.
- An `rg` with no path argument and no piped input tries to read standard input and hangs in the background. Always call `rg` with an explicit path (`.` or a file).

## Editing JSON, JS and TS files

- Do not change a single field in a JSON/JS/TS file with `sed`/`perl -pi`.
- Parse the file instead (for JSON, `node -e` with `JSON.parse`/`JSON.stringify`), or edit it directly with the edit tool.
- The parse-and-rewrite method is for generated or machine-formatted JSON only.
- Hand-formatted JSON (for example, with collapsed arrays) is different, because `JSON.stringify` reformats the whole file and produces a huge diff. There:
  - make a targeted text edit with the edit tool;
  - verify with `JSON.parse` that only the expected field changed;
  - verify that the line diff covers only the target lines.
- `sed`/`perl` are forbidden there as well.

## String.replace with `$` text

- If the second argument of `String.replace` is text that may contain a `$` pattern (such as SQL `$$` blocks), pass it as a function (`() => metin`).
- Special patterns such as `$&` and `$$` silently corrupt the text.

## Names of files a subagent writes

- The name (last path segment) of a `.md` file a subagent will write must not start with `report`. Use `reports/<job>.md` or the name of the work instead.
- The reason: Claude Code refuses to let a subagent write such a `.md` file, with "Subagents should return findings as text". The result then stays only in the agent's reply.

## Local env files

- Local env files are not an unlimited write area.
- When the task has an explicit env-contract requirement, update the needed local/gitignored env file without losing existing values, and report the change.
- Never write a secret or value into a report, prompt, log or scratchpad.
- Do not touch env state unrelated to the task.
