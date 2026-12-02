#!/bin/bash
# Commits the named files in one repo: commit-group.sh REPO "MESSAGE" FILE...
# Holds git-<repo> until exit, INT, TERM or HUP. SIGKILL leaves the lock behind.
# Stops if the index already contains staged changes or the staged whitespace check fails.
# COMMIT_SIGNATURE adds an optional signature line. This script does not push.
# With COMMIT_FINGERPRINT from acceptance-fingerprint.sh, all checks run under the Git lock:
#   Before staging, the changed paths must match the file list and HEAD must match COMMIT_HEAD if set (exit 8).
#   A merge, cherry-pick, revert or rebase in progress also stops before staging (exit 8).
#   After staging, the path set and --index fingerprint must match (exit 7, stage kept).
#   A whitespace check exit 1 or 2 gives exit 6. Another nonzero exit gives exit 10. Both keep the stage.
#   After committing, prints sha=<full sha> and checks the single parent, the full path set and the fingerprint.
#   A mismatch gives exit 9 and leaves the commit in place. Git hooks still run.
#   A Git read or verification failure gives exit 10. If the commit SHA is known, the last stdout line
#   is UNVERIFIED sha=<full sha> <step>. If a Git read fails after `git commit` starts, the diagnostic also says
#   "the commit may have been made".
#   If the pre-commit path set cannot be computed (creating the temp directory, writing the list, sorting,
#   comparing or reading back an intermediate file), exit 10 with `Could not verify path set (<step>)`.
#   Check each operation's exit status before the next step reads its intermediate file.
#   The guarded commit handles inherited errexit. INT, TERM or HUP after it starts exits 130, 143 or 129.
#   acceptance-chain.mjs reads Git state back and reports `commit: unknown` if HEAD and branch cannot be proven unchanged.
# Pass only files owned entirely by this task. The script stages entire files. For shared files, stage and verify
# the relevant hunks manually (git-commit-push/SKILL.md › Staging and committing only the work's file list).
REPO=${1:?repo}; MSG=${2:?commit message required}; shift 2; [ $# -gt 0 ] || { echo "file list is empty"; exit 2; }
PROJECTS_DIR=${RELEASE_PROJECTS_DIR:-$HOME/Projects}
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
L="$PROJECTS_DIR/follow-ups/in-flight/locks/git-$REPO"
NPM_OWN=0; GIT_OWN=0; TMPD=""; TMPD_OWN=0; COMMITTED=0; FULL=""
cleanup() {
  [ "$GIT_OWN" != 1 ] || rmdir "$L"
  [ "$NPM_OWN" != 1 ] || rmdir "$PROJECTS_DIR/follow-ups/in-flight/locks/npm-$REPO"
  { [ "$TMPD_OWN" != 1 ] || [ -z "$TMPD" ]; } || rm -rf "${TMPD:?}"
}
# A git read that failed while COMMIT_FINGERPRINT is set: exit 10; once `git commit` has started (COMMITTED=1) the commit may exist.
gitfail() {
  if [ "$COMMITTED" = 1 ]; then
    echo "Git read failed: $1; the commit may have been made"
    # Once the sha is known, the final stdout line is the structured one the chain takes the sha from.
    [ -z "$FULL" ] || echo "UNVERIFIED sha=$FULL $1"
  else
    echo "Git read failed: $1"
  fi
  exit 10
}
# A set or list computation before `git commit` that could not run while COMMIT_FINGERPRINT is set: exit 10.
path_set_error() { echo "Could not verify path set ($1)"; exit 10; }
# At most 5 names, then a count.
format_paths() {
  local a=("$@") out="" i
  [ ${#a[@]} -gt 0 ] || { printf '%s' '-'; return; }
  for ((i = 0; i < ${#a[@]} && i < 5; i++)); do out="${out:+$out, }${a[$i]}"; done
  [ ${#a[@]} -le 5 ] || out="$out (+$((${#a[@]} - 5)) more, total ${#a[@]})"
  printf '%s' "$out"
}
# The lock is this run's from here on; a normal exit, INT, TERM or HUP releases it (plain SIGKILL leaves it behind).
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
cd "$PROJECTS_DIR/$REPO" || exit 2
if [ -n "${RELEASE_ID:-}" ] && [ -d expo ]; then
  # The pin plan cannot be superseded or its install changed during this short
  # commit. Queue admission is not needed for a Git-only operation.
  mkdir "$PROJECTS_DIR/follow-ups/in-flight/locks/npm-$REPO" || { echo "npm lock is busy: $REPO"; exit 3; }
  NPM_OWN=1
  python3 "$SCRIPT_DIR/release-plan.py" pin-guard --release "$RELEASE_ID" --app "$REPO" || exit $?
fi
mkdir "$L" || { echo "Git lock is busy: $REPO"; exit 3; }; GIT_OWN=1
[ -z "${COMMIT_FINGERPRINT:-}" ] || export GIT_LITERAL_PATHSPECS=1
irc=0; idx=$(git diff --cached --name-only) || irc=$?
if [ "$irc" -ne 0 ] && [ -n "${COMMIT_FINGERPRINT:-}" ]; then gitfail "diff --cached --name-only"; fi
if [ -n "$idx" ]; then echo "Index is not empty: $REPO"; exit 4; fi
if [ -n "${COMMIT_FINGERPRINT:-}" ]; then
  # Under the lock: the repo's uncommitted set must be exactly the given list (and HEAD the expected parent).
  # Every intermediate file is checked by its writer's exit code before the next step reads it.
  # Only a folder of the template's exact shape is this run's and removed on exit (also when mktemp failed after creating it).
  TP="${TMPDIR:-/tmp}/commit-group."
  trc=0; TMPD=$(mktemp -d "${TP}XXXXXX") || trc=$?
  case "$TMPD" in
    "$TP"[A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9])
      if [ -d "$TMPD" ] && [ ! -L "$TMPD" ]; then TMPD_OWN=1; fi ;;
  esac
  { [ "$trc" -eq 0 ] && [ "$TMPD_OWN" = 1 ]; } || path_set_error "mktemp -d"
  case "$TMPD" in /*) ;; *) path_set_error "mktemp -d (expected an absolute path)" ;; esac
  printf '%s\n' "$@" > "$TMPD/list" || path_set_error "path list"
  printf '%s\0' "$@" > "$TMPD/arg.raw" || path_set_error "path list"
  src=0; LC_ALL=C sort -z -u "$TMPD/arg.raw" > "$TMPD/arg.z" || src=$?
  [ "$src" -eq 0 ] || path_set_error "sort path list, exit $src"
  git status --porcelain -z --no-renames -uall > "$TMPD/st.raw" || gitfail "status --porcelain"
  : > "$TMPD/st.z" || path_set_error "status list"
  : > "$TMPD/st.chk" || path_set_error "status list"
  # Every entry ends with NUL; text after the last NUL (left in ent when read stops) is malformed git output.
  # A file that does not open ends the loop with status 1; every entry read is also written back to st.chk and compared with
  # st.raw, because `read` returns the same status for a read error as for the end of the file.
  ent=""
  while IFS= read -r -d '' ent; do
    printf '%s\0' "$ent" >> "$TMPD/st.chk" || path_set_error "status list"
    code=${ent:0:2}; p=${ent:3}
    # The worktree policy's untracked node_modules link is not a change (as in narrow-gate.sh).
    if [ "$code" = '??' ] && [ -L "$p" ] && [ "${p##*/}" = node_modules ]; then continue; fi
    printf '%s\0' "$p" >> "$TMPD/st.z" || path_set_error "status list"
  done < "$TMPD/st.raw" || path_set_error "could not read status"
  printf '%s' "$ent" >> "$TMPD/st.chk" || path_set_error "status list"
  crc=0; cmp -s "$TMPD/st.chk" "$TMPD/st.raw" || crc=$?
  [ "$crc" -eq 0 ] || path_set_error "could not read status, cmp exit $crc"
  [ -z "$ent" ] || gitfail "status --porcelain (output)"
  src=0; LC_ALL=C sort -z -u "$TMPD/st.z" > "$TMPD/st.s.z" || src=$?
  [ "$src" -eq 0 ] || path_set_error "sort status, exit $src"
  crc=0; cmp -s "$TMPD/arg.z" "$TMPD/st.s.z" || crc=$?
  [ "$crc" -le 1 ] || path_set_error "cmp status, exit $crc"
  [ "$crc" -eq 0 ] || { echo "Repo changes differ from the file list"; exit 8; }
  HEAD0=$(git rev-parse HEAD) || gitfail "rev-parse HEAD"
  if [ -n "${COMMIT_HEAD:-}" ]; then
    [ "$HEAD0" = "$COMMIT_HEAD" ] || { echo "HEAD changed (expected $COMMIT_HEAD)"; exit 8; }
  fi
  # An unfinished merge, cherry-pick, revert or rebase is somebody else's operation; the commit would take it over.
  for k in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD; do
    vrc=0; git rev-parse -q --verify "$k" > /dev/null || vrc=$?
    if [ "$vrc" -eq 0 ]; then echo "Git operation in progress: $k"; exit 8; fi
    [ "$vrc" -eq 1 ] || gitfail "rev-parse --verify $k"
  done
  gd=$(git rev-parse --git-dir) || gitfail "rev-parse --git-dir"
  for k in rebase-merge rebase-apply; do
    if [ -e "$gd/$k" ]; then echo "Git operation in progress: $k"; exit 8; fi
  done
fi
git add -- "$@" || exit 5
if [ -z "${COMMIT_FINGERPRINT:-}" ]; then
  # Unset: the original conditional form (a failing command in an `||` list never trips an inherited errexit).
  git diff --cached --check || { echo "Whitespace check failed. Staged changes kept"; exit 6; }
else
  # Guarded: the status is captured so that an inherited errexit cannot end the script here.
  crc=0; git diff --cached --check || crc=$?
  if [ "$crc" -ne 0 ]; then
    if [ "$crc" -ne 1 ] && [ "$crc" -ne 2 ]; then
      echo "Git read failed: diff --cached --check (exit $crc; staged changes kept)"; exit 10
    fi
    echo "Whitespace check failed. Staged changes kept"; exit 6
  fi
fi
if [ -n "${COMMIT_FINGERPRINT:-}" ]; then
  git diff --cached --name-only --no-renames -z > "$TMPD/stg.raw" || gitfail "diff --cached --name-only"
  src=0; LC_ALL=C sort -z -u "$TMPD/stg.raw" > "$TMPD/stg.z" || src=$?
  [ "$src" -eq 0 ] || path_set_error "sort staged paths, exit $src; staged changes kept"
  crc=0; cmp -s "$TMPD/arg.z" "$TMPD/stg.z" || crc=$?
  [ "$crc" -le 1 ] || path_set_error "cmp staged paths, exit $crc; staged changes kept"
  [ "$crc" -eq 0 ] || { echo "Staged paths differ. Staged changes kept"; exit 7; }
  prc=0; got=$("$SCRIPT_DIR/acceptance-fingerprint.sh" --index . "$TMPD/list") || prc=$?
  [ "$prc" -ne 15 ] || gitfail "acceptance-fingerprint.sh --index"
  [ "$prc" -eq 0 ] || { echo "Could not compute fingerprint. Staged changes kept"; exit 7; }
  [[ "$got" =~ ^[0-9a-f]{64}$ ]] || { echo "Could not compute fingerprint. Staged changes kept"; exit 7; }
  [ "$got" = "$COMMIT_FINGERPRINT" ] || { echo "Fingerprint mismatch. Staged changes kept"; exit 7; }
  # Display count only, read from no file: the stage set equals the listed set (compared above), so it is the number of
  # distinct listed paths.
  n=0; seen=()
  for a in "$@"; do
    d=0
    for s in ${seen[@]+"${seen[@]}"}; do [ "$s" != "$a" ] || { d=1; break; }; done
    [ "$d" = 1 ] || { seen+=("$a"); n=$((n + 1)); }
  done
else
  n=$(git diff --cached --name-only | wc -l | tr -d ' ')
fi
if [ -n "${COMMIT_FINGERPRINT:-}" ]; then
  # From here on every exit 10 says the commit may exist; the status is captured so that an inherited errexit cannot end the
  # script at a failing `git commit`.
  COMMITTED=1
  rc=0
  if [ -n "$COMMIT_SIGNATURE" ]; then git commit -q -m "$MSG" -m "$COMMIT_SIGNATURE" || rc=$?; else git commit -q -m "$MSG" || rc=$?; fi
else
  if [ -n "$COMMIT_SIGNATURE" ]; then git commit -q -m "$MSG" -m "$COMMIT_SIGNATURE"; else git commit -q -m "$MSG"; fi; rc=$?
fi
if [ -n "${COMMIT_FINGERPRINT:-}" ]; then
  # The sha is taken first, so a failed display read after a real commit still reports it (UNVERIFIED sha=<full> …).
  if [ "$rc" -eq 0 ]; then full=$(git rev-parse HEAD) || gitfail "rev-parse HEAD"; FULL=$full; fi
  lg=$(git log --oneline -1) || gitfail "log --oneline -1"
  echo "$REPO $(printf '%s' "$lg" | cut -c1-95) [$n files] rc=$rc"
else
  echo "$REPO $(git log --oneline -1 | cut -c1-95) [$n files] rc=$rc"
fi
if [ -n "${COMMIT_FINGERPRINT:-}" ] && [ "$rc" -eq 0 ]; then
  echo "sha=$full"
  # A verification step that could not run is exit 10 (sha known, outcome unknown), never a confirmed difference (9).
  # The final stdout line is `UNVERIFIED sha=<full> <step>`; the underlying git stderr came before it.
  unver() { echo "Could not verify commit ($1); the commit may have been made"; echo "UNVERIFIED sha=$full $1"; exit 10; }
  pl=$(git rev-list --parents -n 1 "$full") || gitfail "rev-list --parents $full"
  # Split without a here-string (Bash 3.2 writes one to a temp file): only hex object names separated by single spaces.
  [[ "$pl" =~ ^[0-9a-f]{40,64}(\ [0-9a-f]{40,64})*$ ]] || unver "invalid rev-list --parents output"
  pa=($pl)
  if [ "${#pa[@]}" -ne 2 ] || [ "${pa[1]}" != "$HEAD0" ]; then
    echo "Commit parent differs: sha=$full (expected one parent, $HEAD0; found: ${pa[*]:1})"; exit 9
  fi
  par=${pa[1]}
  git diff-tree -r --no-commit-id --name-only --no-renames -z "$par" "$full" > "$TMPD/dt.raw" || gitfail "diff-tree $full"
  LC_ALL=C sort -z -u "$TMPD/dt.raw" > "$TMPD/dt.z" || unver "sort"
  crc=0; cmp -s "$TMPD/arg.z" "$TMPD/dt.z" || crc=$?
  [ "$crc" -le 1 ] || unver "cmp"
  if [ "$crc" -eq 1 ]; then
    # cmp has read both lists and found them different (a confirmed 9); the names below are display only.
    extra=(); missing=(); cm=(); drc=0
    while IFS= read -r -d '' p; do
      cm+=("$p")
      found=0; for a in "$@"; do [ "$a" != "$p" ] || { found=1; break; }; done
      [ "$found" = 1 ] || extra+=("$p")
    done < "$TMPD/dt.z" || drc=$?
    if [ "$drc" -ne 0 ]; then echo "Commit path set differs: sha=$full (could not read paths)"; exit 9; fi
    for a in "$@"; do
      found=0; for p in "${cm[@]}"; do [ "$a" != "$p" ] || { found=1; break; }; done
      [ "$found" = 1 ] || missing+=("$a")
    done
    echo "Commit path set differs: sha=$full extra: $(format_paths "${extra[@]}"); missing: $(format_paths "${missing[@]}")"
    exit 9
  fi
  prc=0; got=$("$SCRIPT_DIR/acceptance-fingerprint.sh" --commit "$full" . "$TMPD/list") || prc=$?
  [ "$prc" -ne 15 ] || gitfail "acceptance-fingerprint.sh --commit $full"
  [ "$prc" -eq 0 ] || unver "acceptance-fingerprint.sh --commit exit $prc"
  [[ "$got" =~ ^[0-9a-f]{64}$ ]] || unver "acceptance-fingerprint.sh --commit returned invalid output"
  [ "$got" = "$COMMIT_FINGERPRINT" ] || { echo "Commit content differs: sha=$full"; exit 9; }
fi
exit $rc
