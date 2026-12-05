#!/bin/zsh
# Leak guard for the PUBLIC dotfiles repo (github.com/austintheriot/dotfiles).
#
# Called by tests/pre-commit (staged mode) and tests/pre-push (range mode).
#
# Two layers:
#
#   1. Generic credential rules, defined here. They match on shape (key
#      prefixes, secret-shaped assignments, bare UUIDs) and name nothing
#      specific, so they are safe to keep in a public file.
#
#   2. Project term rules, read from ~/.claude/local/leak-patterns.conf. Those
#      are the employer, product, repo, workflow, and ticket-prefix patterns.
#      They live outside this repo on purpose: writing the terms we defend
#      against into a public file would itself be the disclosure this guard
#      exists to prevent. See ~/DOTFILES-GL.md.
#
# The info/exclude list blocks paths known in advance. This guard catches what
# it cannot anticipate: internal content inside a file that legitimately belongs
# in this repo.
#
# Two modes:
#
#   (no argument)        scans staged content; run by tests/pre-commit
#   --range <a>..<b>     scans every commit in the range; run by tests/pre-push
#
# Range mode scans each commit's own diff, not the net diff of the range. A
# secret added in one commit and removed in the next has an empty net diff
# but is still in the pushed history, so it is still published.
#
# A reviewed binary is admitted by tests/leak-binary-allow (exact path and
# exact sha256), not by the override below. See "Content-pinned binary
# allowlist".
#
# Override for a verified false positive:  SKIP_LEAK_CHECK=1 config commit ...
# Never use --no-verify; it skips every hook, the test suite included.

mode=commit
range=''
case "${1:-}" in
  '') ;;
  --range)
    if [ -z "${2:-}" ]; then
      echo "usage: leak-check.sh [--range <a>..<b>]" >&2
      exit 2
    fi
    mode=push
    range=$2
    ;;
  *)
    echo "usage: leak-check.sh [--range <a>..<b>]" >&2
    exit 2
    ;;
esac

if [ "$mode" = push ]; then
  hook=pre-push
  blocked='PUSH BLOCKED: this repo is PUBLIC and the pushed commits look internal.'
else
  hook=pre-commit
  blocked='COMMIT BLOCKED: this repo is PUBLIC and the staged content looks internal.'
fi

# Matched against true values rather than tested for non-emptiness: `[ -n ]`
# is true for the string "0", so SKIP_LEAK_CHECK=0 disabled the guard for
# anyone who meant the opposite. An unrecognized value is announced rather
# than silently declining, because the person who set it believes the guard is
# off and would not understand the block.
case "${SKIP_LEAK_CHECK:-}" in
  '') ;;
  1|true|TRUE|True|yes|YES|Yes)
    echo "$hook: leak check SKIPPED via SKIP_LEAK_CHECK" >&2
    exit 0
    ;;
  *)
    echo "$hook: SKIP_LEAK_CHECK=$SKIP_LEAK_CHECK is not a recognized true value, scanning anyway" >&2
    ;;
esac

if [ "$mode" = push ]; then
  if ! git rev-list --count "$range" >/dev/null 2>&1; then
    echo "leak-check: cannot resolve range $range" >&2
    exit 2
  fi
fi

PATTERN_FILE="${LEAK_PATTERN_FILE:-$HOME/.claude/local/leak-patterns.conf}"
ALLOW_FILE="${LEAK_ALLOW_FILE:-$HOME/.claude/local/leak-allow.conf}"

# Shared range-mode `git log` flags, so changed_paths and added_lines cannot
# drift apart on the filters they scan under.
#
# --diff-merges=first-parent shows each merge commit's own diff against its
# first parent, so content introduced only by the merge (a conflict
# resolution, an "evil merge") is scanned. This is a diff-format flag, not a
# traversal flag: unlike --first-parent, it does not skip side-branch commits,
# which the range still walks and scans on their own.
#
# Renamed content is re-scanned at its new path on purpose (no -M): a project
# term arriving at a new path is a fresh disclosure at that path, so the cost
# of a false block on a pure rename is preferred over a missed leak.
# --no-renames is required, not cosmetic.
#
# With rename detection on, git pairs an add and a delete of similar content
# into ONE entry reported under the NEW path only. `--name-only` (which
# builds the path list) still lists the old path, so the old path has no
# `+++ b/<path>` header in the scan text and unscannable_paths blocks the
# push for a path that carries nothing.
#
# Measured on this repo's first push of `main`: 9 paths blocked this way,
# every one a file moved to a new directory years ago. Verified the mechanism
# by re-running one path with and without the flag: with detection on the
# header count is 0, with --no-renames it is 1.
#
# Turning detection off also scans strictly more text, which is the safe
# direction for a leak guard: a rename whose content changed en route gets
# read as a delete plus an add, and the add is scanned.
RANGE_LOG_FLAGS=(--diff-filter=ACMR --diff-merges=first-parent --no-renames)

# Raw path bytes from every git call this script spawns, INCLUDING the ones
# under `xargs -0`, which exec a git binary and so would miss a shell
# function. Without this, git C-quotes any path with a byte outside printable
# ASCII ("caf\303\251/"), the quoted form fed back to `git diff -- <path>`
# matched nothing, and every such path was blocked as "no readable diff" with
# a diagnosis naming .gitattributes and binaries. Wrong cause, and no
# non-ASCII path was committable. The header match in unscannable_paths
# needs the same setting, or the list and the headers disagree byte for byte.
export GIT_CONFIG_PARAMETERS="'core.quotePath=false'"

TMP_OUT=$(mktemp) || exit 2
TMP_ERR=$(mktemp) || exit 2
trap 'rm -f "$TMP_OUT" "$TMP_ERR"' EXIT
trap 'rm -f "$TMP_OUT" "$TMP_ERR"; exit 130' INT
trap 'rm -f "$TMP_OUT" "$TMP_ERR"; exit 143' TERM HUP

# The paths the scan covers, one per line, for the current mode.
changed_paths() {
  if [ "$mode" = push ]; then
    : > "$TMP_OUT"
    if ! git log --format= --name-only "${RANGE_LOG_FLAGS[@]}" "$range" \
        >> "$TMP_OUT" 2>"$TMP_ERR"; then
      echo "leak-check: git log failed scanning changed paths for $range" >&2
      cat "$TMP_ERR" >&2
      return 2
    fi
    grep -v '^$' "$TMP_OUT" | sort -u
  else
    git diff --cached --name-only --diff-filter=ACMR --no-renames
  fi
}

# The diff text for the given paths (read from stdin, one per line).
#
# Returns the whole diff rather than only the added lines, because the caller
# needs both: the content rules read the + lines, and the hunk-coverage check
# needs the file headers. Returning one value that serves both keeps a single
# git invocation and removes the TMP_OUT aliasing the two callers had.
scan_diff() {
  if [ "$mode" = push ]; then
    : > "$TMP_OUT"
    if ! tr '\n' '\0' | xargs -0 git log --format= --no-color -U0 \
        "${RANGE_LOG_FLAGS[@]}" -p "$range" -- >> "$TMP_OUT" 2>"$TMP_ERR"; then
      echo "leak-check: git log failed scanning added lines for $range" >&2
      cat "$TMP_ERR" >&2
      return 2
    fi
    cat "$TMP_OUT"
  else
    tr '\n' '\0' | xargs -0 git diff --cached --no-color -U0 --no-renames -- 2>/dev/null
  fi
}

# The scanned paths that produced no file header in the diff.
#
# Pure: both inputs are caller-supplied, so this makes no git call and is
# exercisable without a repository.
#
# Matched against the anchored `+++ b/<path>` header rather than by searching
# the diff for the path anywhere. A free-text search reports a path as scanned
# when a longer path containing it appears (styles.css satisfied by
# vendor/styles.css, verified), which is a hole in the shape this check exists
# to close.
#
# A path with no header was not scanned. Two evasions share that signature: a
# .gitattributes `-diff` marking on ordinary text, and a genuinely binary
# file. Both produce "Binary files ... differ" and no header.
unscannable_paths() {
  local path_list=$1 diff_text=$2
  local headers
  # The header set is extracted once, then compared as sets. Re-piping the
  # whole diff through a fresh grep per path is quadratic: measured at 3.7
  # seconds for 400 paths against a small diff, and pre-push runs this per
  # pushed range, with two ranges when mac and linux land in one atomic push.
  #
  # Both header spellings are kept: `+++ b/path` is the default, and
  # `+++ path` is what --no-prefix output produces.
  # An empty file counts as scanned. Git emits a `diff --git` line for it and
  # no hunk at all, because there is no content to show, so it never produces
  # a `+++` header. It also cannot carry a secret: the blob is zero bytes.
  # Treating it as unscannable blocked a push over a 0-byte file nobody
  # references.
  #
  # Matched on the index line's all-zero destination hash rather than on the
  # path, so this recognises the CONDITION and not one known file. `e69de29`
  # is git's empty blob; the destination side of an index line is what the
  # file became.
  local empty_paths
  empty_paths=$(printf '%s\n' "$diff_text" \
    | awk '
        /^diff --git a\// { path = $3; sub(/^a\//, "", path); next }
        /^index [0-9a-f]+\.\.e69de29/ { if (path != "") print path }
      ' \
    | sort -u)
  headers=$(printf '%s\n' "$diff_text" \
    | sed -n -e 's|^+++ b/\(.*\)$|\1|p' -e 's|^+++ \([^b].*\)$|\1|p' \
    | grep -v '^/dev/null$' \
    | sort -u)
  headers=$(printf '%s\n%s\n' "$headers" "$empty_paths" | grep -v '^$' | sort -u)
  printf '%s\n' "$path_list" | sort -u | comm -23 - <(printf '%s\n' "$headers")
}

# --- Content-pinned binary allowlist ----------------------------------------
#
# A few reviewed binaries belong in this repo (a signed file that cannot be
# rebuilt from source here). They have no diff header, so the check above
# blocks them like any other unreadable path. tests/leak-binary-allow lets
# one through only by exact path AND exact sha256: a changed byte, or the
# same bytes at another path, still blocks.
#
# This replaces SKIP_LEAK_CHECK for that case. The skip has no path scope, so
# using it for one binary also skipped every other rule on every other path
# in the commit, and at pre-push it had to cover the whole unscanned range,
# again on every re-sign.
#
# The allowlist is read from the same place as the binary it judges: the
# index in staged mode, and each commit's own tree in push mode. So an entry
# and the binary it admits are reviewed in the same commit, and a later
# allowlist edit cannot launder an earlier commit's bytes.
#
# Everything here fails closed. A missing allowlist, a malformed line, a git
# error, or no hash tool means "not allowed", and the path stays blocked.
BINARY_ALLOW_LIST=tests/leak-binary-allow

# sha256sum first: the Debian test image ships coreutils but not the perl
# package that provides shasum. macOS ships both.
if command -v sha256sum >/dev/null 2>&1; then
  SHA256_TOOL=(sha256sum)
elif command -v shasum >/dev/null 2>&1; then
  SHA256_TOOL=(shasum -a 256)
else
  SHA256_TOOL=()
fi

# The sha256 of a git blob, as the 64 lowercase hex characters both tools
# print. Fails when git or the tool fails, or when the output has another
# shape, so a truncated digest can never be compared.
blob_sha256() {
  local oid=$1 digest
  [ ${#SHA256_TOOL} -gt 0 ] || return 1
  digest=$(git cat-file blob "$oid" | "${SHA256_TOOL[@]}"; exit $(( pipestatus[1] || pipestatus[2] ))) \
    || return 1
  digest=${digest%% *}
  [[ $digest =~ '^[0-9a-f]{64}$' ]] || return 1
  printf '%s\n' "$digest"
}

# Succeeds when the allowlist text has an entry for exactly this path with
# exactly this sha256.
#
# Pure: every input is an argument, so this makes no git call.
#
# A line is `<repo-relative path> <sha256>`. `#` comment lines and blank lines
# are skipped. Any other line that does not parse fails the WHOLE list, not
# only that line: a typo must never be read as a looser rule, and a list
# whose author cannot write it correctly has not been reviewed. Only
# lowercase hex is accepted, because that is what the hash tools print, and
# the path is compared as a whole string, never as a pattern or a suffix.
#
# A path may have one entry. Two entries leave the reviewed version
# ambiguous (either hash used to pass), so a second one fails the check, the
# same rule the installer's parser in tools/thumper/scripts/focus-shortcut.ts
# applies.
allowlist_permits() {
  local want_path=$1 want_sha=$2 text=$3 line entries=0 found=1
  local -a match mbegin mend
  for line in "${(@f)text}"; do
    [[ $line =~ '^[[:space:]]*(#.*)?$' ]] && continue
    [[ $line =~ '^([^[:space:]](.*[^[:space:]])?) ([0-9a-f]{64})$' ]] || return 1
    [[ "${match[1]}" == "$want_path" ]] || continue
    entries=$(( entries + 1 ))
    [[ "${match[3]}" == "$want_sha" ]] && found=0
  done
  [ "$entries" -eq 1 ] || return 1
  return $found
}

# The revisions whose version of a path must match the allowlist, one per
# line: every commit in the range for push mode. For staged mode the one
# "revision" is `:0`, so the lookup reads `:0:<path>`, stage 0 of the index.
#
# Not the shorter `:<path>`: git reads `:0:<rest>` as stage 0 of `<rest>`, so
# a staged path named `0:res/x.bin` was hashed from the blob of `res/x.bin`,
# and unreviewed bytes passed under a reviewed hash (found in security
# review). With the stage written out, git takes everything after the second
# colon as the path. Push mode's `<full sha>:<path>` already takes the whole
# rest as the path: `^{}`, `@{1}` and `~0` inside a path were measured to
# resolve to that path's own blob, and the suite holds both modes to it.
#
# Push mode walks every commit of the range rather than only the commits a
# path-limited `git log` reports as touching the path. Path limiting applies
# history simplification, which can hide a side-branch commit or a merge
# whose bytes are still published. Checking each commit where the path
# exists is a superset of "each commit that touches it", which is the safe
# direction.
binary_revisions() {
  if [ "$mode" = push ]; then
    git rev-list "$range"
  else
    printf ':0\n'
  fi
}

# Prints `<path> <sha256>` for each version of the path that the allowlist of
# its own revision does not permit. A version whose hash cannot be computed
# prints `<path> sha256-unavailable`.
#
# Succeeds only by reaching its last line with nothing printed. The caller
# requires both the success status and the empty output, because a zsh
# runtime error inside a function (a bad subscript, measured while writing
# this) aborts it with status 1 and EMPTY output: a first draft that read
# only the output took that as "every version permitted" and let an unlisted
# binary through.
binary_versions_permitted() {
  local binary_path=$1 revisions lookups
  local -a lines
  local -A judged
  local i checked=0 unlisted=0 blob_line allow_line blob_oid allow_oid pair digest allow_text

  if ! revisions=$(binary_revisions); then
    printf '%s sha256-unavailable\n' "$binary_path"
    return 1
  fi

  # One cat-file process for every revision, two lookups each: the path and
  # the allowlist. --batch-check prints exactly one line per input line, in
  # order, so the output pairs up with the input by position.
  if ! lookups=$(printf '%s\n' "${(@f)revisions}" \
      | while IFS= read -r rev; do
          printf '%s:%s\n%s:%s\n' "$rev" "$binary_path" "$rev" "$BINARY_ALLOW_LIST"
        done \
      | git cat-file --batch-check='%(objectname) %(objecttype)'); then
    printf '%s sha256-unavailable\n' "$binary_path"
    return 1
  fi
  lines=("${(@f)lookups}")
  if [ $(( ${#lines} % 2 )) -ne 0 ]; then
    printf '%s sha256-unavailable\n' "$binary_path"
    return 1
  fi

  for (( i = 1; i < ${#lines}; i += 2 )); do
    blob_line=${lines[i]}
    allow_line=${lines[i + 1]}

    # A lookup line is `<oid> blob` when the object exists. Its input began
    # with a revision and a colon, so a crafted path cannot forge that shape.
    # Absent at this revision means the path was deleted there, and a
    # deleted path publishes no bytes. Any other answer (a tree, a gitlink,
    # an ambiguous name) is not a version this check can judge.
    if [[ $blob_line == *' missing' ]]; then
      continue
    fi
    checked=1
    if [[ ! $blob_line =~ '^[0-9a-f]{40,64} blob$' ]]; then
      printf '%s sha256-unavailable\n' "$binary_path"
      unlisted=1
      continue
    fi
    blob_oid=${blob_line%% *}

    if [[ $allow_line =~ '^[0-9a-f]{40,64} blob$' ]]; then
      allow_oid=${allow_line%% *}
    else
      allow_oid=none
    fi

    # The range can hold hundreds of commits that share one version and one
    # allowlist, so each pair is judged once.
    pair="$blob_oid:$allow_oid"
    [ -n "${judged[$pair]:-}" ] && continue
    judged[$pair]=1

    if ! digest=$(blob_sha256 "$blob_oid"); then
      printf '%s sha256-unavailable\n' "$binary_path"
      unlisted=1
      continue
    fi
    if [ "$allow_oid" = none ] || ! allow_text=$(git cat-file blob "$allow_oid") \
        || ! allowlist_permits "$binary_path" "$digest" "$allow_text"; then
      printf '%s %s\n' "$binary_path" "$digest"
      unlisted=1
    fi
  done

  # A path the diff listed but no revision holds is a contradiction, not a
  # pass.
  if [ "$checked" -eq 0 ]; then
    printf '%s sha256-unavailable\n' "$binary_path"
    return 1
  fi
  [ "$unlisted" -eq 0 ] || return 1
  return 0
}

raw_paths=$(changed_paths)
scan_status=$?
[ "$scan_status" -eq 0 ] || exit 2

# The self-exclusion is a separate step, not a pipe on the capture above:
# piping would make $? describe grep rather than changed_paths.
#
# This script's own source contains the generic patterns it searches for, so
# scanning it would always self-trip. It is the only path excluded in either
# mode, and a change to this file is therefore unguarded and depends on human
# review, so do not add another file here without the same tradeoff in mind.
scan_paths=$(printf '%s\n' "$raw_paths" | grep -v '^tests/leak-check\.sh$')
[ -z "$scan_paths" ] && exit 0

diff_text=$(printf '%s\n' "$scan_paths" | scan_diff)
scan_status=$?
[ "$scan_status" -eq 0 ] || exit 2

unscannable=$(unscannable_paths "$scan_paths" "$diff_text")

# Built as a filter over the unscannable list, not a second list beside it:
# a path leaves the block only by passing binary_versions_permitted, so a
# path that function never saw stays blocked.
blocked_paths=()
unlisted_versions=()
for unscannable_path in "${(@f)unscannable}"; do
  [ -z "$unscannable_path" ] && continue
  if versions=$(binary_versions_permitted "$unscannable_path") && [ -z "$versions" ]; then
    continue
  fi
  blocked_paths+=("$unscannable_path")
  if [ -n "$versions" ]; then
    unlisted_versions+=("${(@f)versions}")
  else
    unlisted_versions+=("$unscannable_path sha256-unavailable")
  fi
done

if [ ${#blocked_paths} -gt 0 ]; then
  echo "" >&2
  echo "  $hook: BLOCKED, these paths produced no readable diff:" >&2
  printf '    %s\n' "${blocked_paths[@]}" >&2
  echo "" >&2
  echo "  A path with no diff header was not scanned. Causes: a" >&2
  echo "  .gitattributes -diff marking, or a binary file." >&2
  echo "  Remove the marking, or move the content out of the repo." >&2
  echo "  A reviewed binary passes only when $BINARY_ALLOW_LIST lists" >&2
  echo "  its exact path and sha256, in the same commit as the binary." >&2
  echo "" >&2
  for unlisted_version in "${unlisted_versions[@]}"; do
    printf '    %s does not permit: %s\n' "$BINARY_ALLOW_LIST" "$unlisted_version" >&2
  done
  echo "" >&2
  exit 2
fi

staged=$(printf '%s\n' "$diff_text" | grep '^+' | grep -v '^+++')
[ -z "$staged" ] && exit 0

fail=0
report() {
  # $1 = label, $2 = matching lines
  [ -z "$2" ] && return
  fail=1
  echo "" >&2
  echo "  [$1]" >&2
  echo "$2" | head -5 | sed 's/^/    /' >&2
  local n
  n=$(echo "$2" | wc -l | tr -d ' ')
  [ "$n" -gt 5 ] && echo "    ... and $((n - 5)) more" >&2
}

# --- Layer 1: generic credential rules -------------------------------------

# Known key prefixes and PEM headers.
report "possible credential" \
  "$(echo "$staged" | grep -ainE 'ghp_[A-Za-z0-9]{20}|gho_[A-Za-z0-9]{20}|github_pat_[A-Za-z0-9_]{20}|xox[baprs]-[A-Za-z0-9-]{10}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20}|-----BEGIN [A-Z ]*PRIVATE KEY|_authToken[[:space:]]*=[[:space:]]*[A-Za-z0-9-]{16}')"

# Secret-shaped assignments with a literal value. Placeholders and environment
# references are fine; a hardcoded value is not.
report "hardcoded secret assignment" \
  "$(echo "$staged" \
    | grep -ainE '(password|passwd|secret|api_?key|auth_?token|access_?token)[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9!@#$%^&*_+-]{12,}' \
    | grep -viE '\$\{|\$[A-Z_]|process\.env|env\.|os\.environ|getenv|<your|example|placeholder|redact|xxxx|\bTOKEN\b[[:space:]]*[:=][[:space:]]*["'"'"']?$')"

# Bare UUID assigned to something. A common shape for registry and API tokens.
report "bare UUID (possible token)" \
  "$(echo "$staged" | grep -ainE '=[[:space:]]*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')"

# --- Layer 2: project term rules, loaded from outside this repo -------------

if [ ! -r "$PATTERN_FILE" ]; then
  # A persistent, machine-local declaration that this machine keeps no term
  # rules. It exists because the env-var opt-out below has to be retyped on
  # every commit, so in practice it is either forgotten (the commit blocks on
  # a machine where that is expected) or exported from a shell profile, which
  # turns the guard off everywhere and leaves no record of the decision.
  #
  # Kept in git config rather than a marker file: it is a deliberate act, it
  # lives outside the worktree so it can never be committed, and it reads back
  # with `config config --get dotfiles.leakPatterns`.
  #
  # What it does NOT do is reduce this to "no guard". Layer 1 above has
  # already run, and a credential still blocks. The machine that declares
  # this has no TERMS to defend; it still has credentials to leak.
  declared=$(git config --get dotfiles.leakPatterns 2>/dev/null)

  # Only the exact string `none` counts. Same lesson as SKIP_LEAK_CHECK=0
  # above: a value whose setter believes it means "off" must never silently
  # mean "on", and the reverse is worse, so anything unrecognized keeps the
  # block and says why.
  declared_none=0
  case "$declared" in
    none) declared_none=1 ;;
    '') ;;
    *)
      echo "  $hook: dotfiles.leakPatterns=$declared is not a recognized value, expected 'none'" >&2
      ;;
  esac

  if [ "${LEAK_ALLOW_NO_PATTERNS:-}" = 1 ] || [ "$declared_none" = 1 ]; then
    if [ "$declared_none" = 1 ]; then
      permitted="dotfiles.leakPatterns=none"
    else
      permitted="LEAK_ALLOW_NO_PATTERNS"
    fi
    # Announced on every run rather than once. An inactive layer that stops
    # being mentioned stops being remembered, and this one is invisible in
    # its passing case by construction.
    echo "" >&2
    echo "  $hook: term rules INACTIVE, permitted by $permitted" >&2
    echo "  Generic credential rules still ran." >&2
    echo "" >&2
  else
    # Layer 1 matches credential SHAPES. Layer 2 is the only thing defending
    # employer and project terms, which is why this repo needs a guard at all.
    # The pattern file is untracked on purpose, so "absent" is the default
    # state of a fresh machine rather than an exotic failure, and that is
    # precisely when setup work is being committed. Warning and continuing
    # published the content it exists to stop.
    #
    # Status 3, not 2: pre-push reports 2 as "could not scan this range",
    # which is a different problem with a different fix.
    echo "" >&2
    echo "  $hook: BLOCKED, no readable pattern file at $PATTERN_FILE" >&2
    echo "  The project term rules cannot run, so this scan is incomplete." >&2
    echo "  Two ways forward, and they are not interchangeable:" >&2
    echo "    - Restore the file, if this machine defends project terms." >&2
    echo "      It is untracked on purpose, so it arrives by a private" >&2
    echo "      channel and never through this repo. It pairs with" >&2
    echo "      $ALLOW_FILE; without that one, tracked files" >&2
    echo "      that legitimately carry terms block every commit." >&2
    echo "    - Declare this machine as keeping no term rules, once:" >&2
    echo "        config config dotfiles.leakPatterns none" >&2
    echo "      Credential rules keep running. Term rules do not." >&2
    echo "      For a single commit instead, LEAK_ALLOW_NO_PATTERNS=1." >&2
    echo "" >&2
    exit 3
  fi
else
  # Some tracked files legitimately contain project terms (documented
  # conventions, local directory paths in shell and tmux config). Those were
  # reviewed and are benign, so the term rules skip them to avoid crying wolf
  # on unrelated future edits. The credential rules above still apply to them.
  if [ -r "$ALLOW_FILE" ]; then
    allow_re=$(grep -vE '^[[:space:]]*(#|$)' "$ALLOW_FILE" | paste -sd '|' -)
  else
    allow_re=''
  fi

  if [ -n "$allow_re" ]; then
    term_scope=$(echo "$scan_paths" | grep -vE "$allow_re")
  else
    term_scope="$scan_paths"
  fi

  if [ -n "$term_scope" ]; then
    # Filtered from $diff_text rather than a second git invocation: a header
    # line names its path right after "+++ b/", so restricting to hunks whose
    # header path is in term_scope reuses the diff already captured above.
    term_headers=$(printf '%s\n' "$term_scope" | sed 's|^|+++ b/|')
    # The header list is read as awk's FIRST input file (via process
    # substitution), not passed through -v: -v does not accept a value
    # containing newlines, and term_headers is a multi-line list. Passing it
    # through -v silently produced an empty `want` array (awk printed
    # "newline in string" and moved on), so the term scope matched nothing
    # for any diff with more than one file. NR==FNR is true only while awk is
    # still reading that first file, which is the idiomatic way to build a
    # lookup table before scanning the real input.
    term_staged=$(awk '
      NR == FNR { want[$0] = 1; next }
      /^\+\+\+ / { in_scope = ($0 in want); next }
      in_scope && /^\+/ && !/^\+\+\+/ { print }
    ' <(printf '%s\n' "$term_headers") <(printf '%s\n' "$diff_text"))

    while IFS= read -r pattern; do
      case "$pattern" in
        ''|\#*) continue ;;
      esac
      report "project term" "$(echo "$term_staged" | grep -ainE "$pattern")"
    done < "$PATTERN_FILE"
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "" >&2
  echo "$blocked" >&2
  echo "" >&2
  echo "  Fix by one of:" >&2
  echo "    - Genericize the wording, then re-stage." >&2
  echo "    - Move the specifics to ~/.claude/local/ and read them at runtime." >&2
  echo "    - Track the file in the other repo instead (see ~/DOTFILES-GL.md)." >&2
  echo "" >&2
  echo "  If this is a verified false positive:" >&2
  if [ "$mode" = push ]; then
    echo "    SKIP_LEAK_CHECK=1 config push ..." >&2
  else
    echo "    SKIP_LEAK_CHECK=1 config commit ..." >&2
  fi
  echo "" >&2
  exit 1
fi

exit 0
