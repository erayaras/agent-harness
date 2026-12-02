#!/bin/bash
# Delivery fingerprint of a Codex-reviewed job: acceptance-fingerprint.sh [--index | --commit SHA] REPO_DIR LIST
# Prints one sha256 (64 hex). LIST holds repo-relative literal paths, one per line (blank lines ignored; sorted and
# de-duplicated before hashing). One record per path: path NUL base-blob-or-"none" NUL new-blob-or-"deleted" NUL mode NUL.
#   base blob  HEAD (or SHA^ with --commit); "none" when the path is not in it.
#   new blob   the working tree (default; `git hash-object --path=<p>`, so filters apply as for `git add`), the index
#              (--index; a path with a nonzero stage is an error) or the tree of SHA (--commit); "deleted" when absent.
#   mode       100755 / 100644 (the executable bit in the working tree; the recorded mode in the index or commit), 000000 when absent.
# Index and tree records are read raw (`git ls-files -s -z`, `git ls-tree -r -z`) and compared to the path byte for byte,
# so a name with a quote character works.
# One input contract with acceptance-chain.mjs. Exit 1: bad input (absolute path, `..` anywhere in the path, empty or `.` segment,
# `.git` segment, trailing `/`, leading `:`, a control character U+0000-U+001F (a NUL byte is checked on the raw LIST bytes) or U+007F, a symlink, a directory or another
# non-regular type, a path below a symlink, an empty list); 3: an internal step failed (the private temp folder, the LIST copy, the
# NUL check, the sort, reading back an intermediate file, the checksum or the final write; a partial output followed by a failing
# exit counts as a failure); 15: a git command failed or gave malformed output. No value is printed unless every step succeeded.
# Reads only; never writes to the repo.
# Every step whose output feeds the fingerprint writes to a file in one private temp folder and its exit status is checked before
# the next step reads that file; the sorted path list is also checked to be exactly the set of listed paths.
# Every read loop over such a file checks that the file opened, and what it read is written back and compared (cmp) with the
# file, so a read error is never taken as the end of the file (`read` returns the same status for both). The records are not
# reread from a file: they are written from memory into a pipe to shasum (whose own file reads do not report read errors), and
# both pipe ends' exit statuses are checked. shasum's own output file is consumed whole: it must be exactly one `<sha>  -` line.
# The main session runs it without --index when it dispatches the review and writes the value into the review directive
# as the line `fingerprint: <SHA>`; acceptance-chain.mjs and commit-group.sh (COMMIT_FINGERPRINT) compare against it.
set -u
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_LITERAL_PATHSPECS=1 GIT_OPTIONAL_LOCKS=0 LC_ALL=C
fail() { echo "acceptance-fingerprint: $1" >&2; exit "${2:-1}"; }
gitfail() { echo "acceptance-fingerprint: Git read failed: git $1" >&2; exit 15; }
OID='[0-9a-f]{40}([0-9a-f]{24})?'

# The private folder is removed on every exit; a signal ends the run through the same trap and prints nothing.
WD=""
trap '[ -z "$WD" ] || rm -rf -- "$WD"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

MODE=tree; SHA=
case "${1:-}" in
  --index) MODE=index; shift ;;
  --commit) [ $# -ge 2 ] || fail "--commit needs a SHA"; MODE=commit; SHA=$2; shift 2 ;;
esac
[ $# -eq 2 ] || fail "usage: acceptance-fingerprint.sh [--index | --commit SHA] REPO_DIR LIST"
REPO=$1; PATH_LIST=$2
[ -r "$PATH_LIST" ] || fail "LIST not readable: $PATH_LIST"

# Only a folder of the template's exact shape is this run's and removed on exit (also when mktemp failed after creating it);
# any other output is never removed.
WP="${TMPDIR:-/tmp}/accept-fingerprint."
trc=0; WD=$(mktemp -d "${WP}XXXXXX") || trc=$?
case "$WD" in
  "$WP"[A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9]) { [ -d "$WD" ] && [ ! -L "$WD" ]; } || WD="" ;;
  *) WD="" ;;
esac
{ [ "$trc" -eq 0 ] && [ -n "$WD" ]; } || fail "mktemp failed" 3
case "$WD" in /*) ;; *) WD="$PWD/$WD" ;; esac

# LIST may be a pipe (/dev/stdin): copy it once, then check and parse the copy.
L=$WD/list
cat < "$PATH_LIST" > "$L" || fail "LIST copy failed: $PATH_LIST" 3
# A NUL byte is bad input, checked on the raw bytes (a Bash variable cannot hold one).
tr -d '\000' < "$L" > "$WD/nonul" || fail "NUL check failed" 3
crc=0; cmp -s "$L" "$WD/nonul" || crc=$?
case "$crc" in
  0) ;;
  1) fail "control character in a path (NUL byte in LIST)" ;;
  *) fail "NUL check failed" 3 ;;
esac

# A loop whose input file does not open ends with status 1 (its body leaves status 0): that is exit 3, never an empty list.
RAW=()
line=""
while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] || continue
  if [[ "$line" =~ [[:cntrl:]] ]]; then fail "control character in a path"; fi
  case "$line" in /* | :* | */) fail "path not repo-relative or not a file path: $line" ;; esac
  case "$line" in *..*) fail "path contains \"..\": $line" ;; esac
  rest=$line
  while :; do
    s=${rest%%/*}
    case "$s" in '' | . | .git) fail "forbidden path segment in: $line" ;; esac
    [ "$rest" != "$s" ] || break
    rest=${rest#*/}
  done
  RAW+=("$line")
done < "$L" || fail "LIST re-read failed" 3
# `read` cannot tell a read error from the end of the file: the parsed lines must be every non-blank line of the copy
# (compared before the empty-list check, so a failed read is exit 3, never "LIST is empty").
: > "$WD/raw" || fail "write failed" 3
if [ ${#RAW[@]} -gt 0 ]; then printf '%s\n' "${RAW[@]}" > "$WD/raw" || fail "write failed" 3; fi
grc=0; grep -v '^$' "$L" > "$WD/raw.chk" || grc=$?
[ "$grc" -le 1 ] || fail "LIST re-read failed" 3
crc=0; cmp -s "$WD/raw" "$WD/raw.chk" || crc=$?
case "$crc" in
  0) ;;
  1) fail "LIST was not read completely" 3 ;;
  *) fail "LIST re-read failed" 3 ;;
esac
[ ${#RAW[@]} -gt 0 ] || fail "LIST is empty"

src=0; LC_ALL=C sort -u "$WD/raw" > "$WD/sorted" || src=$?
[ "$src" -eq 0 ] || fail "sort failed (code $src)" 3
PATHS=()
line=""
while IFS= read -r line || [ -n "$line" ]; do PATHS+=("$line"); done < "$WD/sorted" || fail "sort output unreadable" 3
# The lines read, written back, must be the sort output byte for byte (a read error mid-file shortens them).
[ ${#PATHS[@]} -gt 0 ] || fail "sort gave no paths" 3
printf '%s\n' "${PATHS[@]}" > "$WD/sorted.chk" || fail "write failed" 3
crc=0; cmp -s "$WD/sorted.chk" "$WD/sorted" || crc=$?
case "$crc" in
  0) ;;
  1) fail "sort output not read completely" 3 ;;
  *) fail "sort output unreadable" 3 ;;
esac
# The sorted list must be exactly the set of listed paths in strictly increasing C byte order: a sort that lost or added a
# line, even with exit 0, never reaches the records.
for ((i = 1; i < ${#PATHS[@]}; i++)); do
  [[ "${PATHS[$((i - 1))]}" < "${PATHS[$i]}" ]] || fail "sort output not strictly increasing" 3
done
HIT=()
for r in "${RAW[@]}"; do
  lo=0; hi=$((${#PATHS[@]} - 1)); found=-1
  while [ "$lo" -le "$hi" ]; do
    mid=$(((lo + hi) / 2))
    if [ "${PATHS[$mid]}" = "$r" ]; then found=$mid; break
    elif [[ "${PATHS[$mid]}" < "$r" ]]; then lo=$((mid + 1))
    else hi=$((mid - 1))
    fi
  done
  [ "$found" -ge 0 ] || fail "sort lost a path" 3
  HIT[$found]=1
done
[ ${#HIT[@]} -eq ${#PATHS[@]} ] || fail "sort added a path" 3

cd "$REPO" || fail "REPO_DIR not a directory: $REPO"
if [ "$MODE" = commit ]; then BASE="$SHA^"; else BASE=HEAD; fi

# Reads the NUL-terminated records of FILE into RECS and the text after the last NUL into REST. Exit 3 when FILE does not open
# or when the records read, written back, differ from FILE (a read error looks like the end of the file to `read`): an
# unreadable git output is never taken as an empty or shorter one (an absent entry).
RECS=(); REST=""
read_records() {
  local f=$1 what=$2 r="" crc=0
  RECS=(); REST=""
  while IFS= read -r -d '' r; do RECS+=("$r"); done < "$f" || fail "$what unreadable" 3
  REST=$r
  : > "$f.chk" || fail "write failed" 3
  if [ ${#RECS[@]} -gt 0 ]; then printf '%s\0' "${RECS[@]}" > "$f.chk" || fail "write failed" 3; fi
  printf '%s' "$REST" >> "$f.chk" || fail "write failed" 3
  cmp -s "$f.chk" "$f" || crc=$?
  case "$crc" in
    0) ;;
    1) fail "$what not read completely" 3 ;;
    *) fail "$what unreadable" 3 ;;
  esac
}

# The one tree entry of REV for P (raw `ls-tree -r -z` records): prints "mode blob" or nothing; anything else is bad input.
tree_entry() {
  local rev=$1 want=$2 rec meta name out="" i
  git ls-tree -r -z "$rev" -- "$want" > "$WD/entry" || gitfail "ls-tree -r -z $rev"
  read_records "$WD/entry" "ls-tree output"
  for ((i = 0; i < ${#RECS[@]}; i++)); do
    rec=${RECS[$i]}
    meta=${rec%%$'\t'*}; name=${rec#*$'\t'}
    [ "$name" = "$want" ] || fail "not a regular file in $rev: $want"
    [[ "$meta" =~ ^([0-7]{6})\ ([a-z]+)\ ($OID)$ ]] || gitfail "ls-tree -r -z $rev (output)"
    [ "${BASH_REMATCH[2]}" = blob ] || fail "not a regular file in $rev: $want"
    out="${BASH_REMATCH[1]} ${BASH_REMATCH[3]}"
  done
  # Every record ends with NUL; text after the last NUL is malformed output.
  [ -z "$REST" ] || gitfail "ls-tree -r -z $rev (output)"
  [ ${#RECS[@]} -le 1 ] || fail "not a single entry: $want"
  [ -z "$out" ] || echo "$out"
}

# One record per path, kept in memory until the checksum.
RP=(); RH=(); RN=(); RM=()
for P in "${PATHS[@]}"; do
  head=none
  e=$(tree_entry "$BASE" "$P") || exit $?
  [ -z "$e" ] || head=${e#* }

  new=deleted; mode=000000
  case "$MODE" in
    tree)
      anc=""; rest=$P
      while [ "$rest" != "${rest#*/}" ]; do
        anc="${anc}${rest%%/*}/"
        rest=${rest#*/}
        [ ! -L "${anc%/}" ] || fail "a parent of the path is a symlink: $P"
      done
      if [ -L "$P" ]; then fail "symlink in the list (commit by hand): $P"
      elif [ -d "$P" ]; then fail "directory in the list (list its files): $P"
      elif [ -f "$P" ]; then
        new=$(git hash-object --path="$P" -- "$P") || gitfail "hash-object"
        [[ "$new" =~ ^$OID$ ]] || gitfail "hash-object (output)"
        if [ -x "$P" ]; then mode=100755; else mode=100644; fi
      elif [ -e "$P" ]; then fail "not a regular file: $P"
      fi
      ;;
    index)
      git ls-files -s -z -- "$P" > "$WD/entry" || gitfail "ls-files -s -z"
      read_records "$WD/entry" "ls-files output"
      for ((i = 0; i < ${#RECS[@]}; i++)); do
        rec=${RECS[$i]}
        [ "${rec#*$'\t'}" = "$P" ] || fail "index entry is not exactly the path: $P"
        meta=${rec%%$'\t'*}
        [[ "$meta" =~ ^([0-7]{6})\ ($OID)\ ([0-3])$ ]] || gitfail "ls-files -s -z (output)"
        [ "${BASH_REMATCH[4]}" = 0 ] || fail "index stage ${BASH_REMATCH[4]} for: $P"
        case "${BASH_REMATCH[1]}" in 100644 | 100755) ;; *) fail "index mode ${BASH_REMATCH[1]} for: $P" ;; esac
        mode=${BASH_REMATCH[1]}; new=${BASH_REMATCH[2]}
      done
      [ -z "$REST" ] || gitfail "ls-files -s -z (output)"
      [ ${#RECS[@]} -le 1 ] || fail "more than one index entry for: $P"
      ;;
    commit)
      e=$(tree_entry "$SHA" "$P") || exit $?
      if [ -n "$e" ]; then
        mode=${e%% *}; new=${e#* }
        case "$mode" in 100644 | 100755) ;; *) fail "commit mode $mode for: $P" ;; esac
      fi
      ;;
  esac
  RP+=("$P"); RH+=("$head"); RN+=("$new"); RM+=("$mode")
done
# The records go from memory straight into shasum through a pipe (no file is reread). Both ends' statuses are taken from
# PIPESTATUS in either branch (an inherited errexit cannot end the script on the pipeline): the writer is 0 only when every
# record was written into the pipe, and shasum's own status must be 0.
# The value is printed only when both succeeded and shasum gave exactly one SHA-256; anything else is exit 3 (never a fingerprint).
if for ((i = 0; i < ${#RP[@]}; i++)); do
  printf '%s\0%s\0%s\0%s\0' "${RP[$i]}" "${RH[$i]}" "${RN[$i]}" "${RM[$i]}" || exit 3
done | shasum -a 256 > "$WD/sum"; then pst=("${PIPESTATUS[@]}"); else pst=("${PIPESTATUS[@]}"); fi
[ "${#pst[@]}" -eq 2 ] || fail "checksum pipeline status unreadable" 3
[ "${pst[0]}" -eq 0 ] || fail "record write failed (code ${pst[0]})" 3
[ "${pst[1]}" -eq 0 ] || fail "shasum failed (code ${pst[1]})" 3
fp=""; read -r fp _ < "$WD/sum" || fail "shasum gave no SHA-256" 3
[[ "$fp" =~ ^[0-9a-f]{64}$ ]] || fail "shasum gave no SHA-256" 3
# The whole intermediate must be exactly that one line (`<sha>  -`, shasum's form for stdin): cmp reads both files to their end,
# so a tail after a valid first line (1) and a read error (>1) are both refusals, never a fingerprint.
printf '%s  -\n' "$fp" > "$WD/sum.chk" || fail "write failed" 3
crc=0; cmp -s "$WD/sum.chk" "$WD/sum" || crc=$?
case "$crc" in
  0) ;;
  1) fail "shasum output is not exactly one SHA-256 line" 3 ;;
  *) fail "shasum output unreadable" 3 ;;
esac
printf '%s\n' "$fp" || fail "output write failed" 3
