---
name: fix-issues
description: Use when Austin asks to watch a pull request for review feedback and fix it autonomously -- "/fix-issues", "watch for feedback and fix it", "address the review comments as they come in", "handle the feedback on this PR". Covers human reviewers and AI review bots. Not for a round where Austin wants to review each fix before it is pushed. Use /collaborative-pr-feedback for that.
argument-hint: "[<PR number | PR URL>] | --stop [<PR>] | --tick <PR> <worktree path>"
---

# Fix Issues

Watch one pull request (PR) for review feedback. Fix each clear, actionable item without asking. Hand each item that needs a decision back to Austin. This skill is the implement half that `/monitor-ci` leaves out: `/monitor-ci` reports review comments and never edits, and this skill acts on them.

Three skills share one PR and one worktree:

| Skill | Owns |
|---|---|
| `/fix-issues` | Review feedback: inline comments, review bodies, PR conversation comments, AI review bot comments. |
| `/monitor-ci` | CI status and the AI review bot run. Called after every push this skill makes. |
| `/keep-fresh` | Merges of the base branch. Arm it when the PR is otherwise done, as CLAUDE.md says. |

Run all three in the same session. Each watcher wakes the session only when it exits, and the session runs one wake at a time, so ticks never overlap. Two sessions on one worktree can race.

## Authorization

An invocation of this skill is standing authorization to do these things for the named PR, without asking again:

- Edit, test, and commit fixes on the PR's own branch.
- Push the branch (never `--force`, `--force-with-lease`, or `--no-verify`).
- Run `/monitor-ci` and fix CI failures that this skill's pushes caused.

It is **not** authorization to speak for Austin. Do not reply to a thread, resolve a thread, re-request a review, add or remove a label, or change draft state. Draft every reply in the ledger (Step 4) and show it in the report. Post replies only when Austin asks in a later message, and then only the replies he names.

## Modes

- **Start** (`/fix-issues [PR]`): Step 1, one tick at once, then Step 2.
- **Tick** (`/fix-issues --tick <PR> <worktree>`): the watcher's exit output names this command (Step 2). Run Step 3 in `<worktree>`, then arm the watcher again.
- **Stop** (`/fix-issues --stop [PR]`): `bun ~/.claude/scripts/pr-watch.ts stop --repo <repo> --pr <PR> --kind feedback`. Report the result and the open needs-discussion items.

`/monitor-ci` can also hand off to this skill. When its Step 4 finds new AI review comments and `pr-watch.ts status --repo <repo> --pr <PR>` lists a `feedback` watcher, run one tick at once instead of waiting for the watcher.

## Step 1: Resolve the PR

```bash
gh pr view <PR> --json number,url,state,headRefName,baseRefName,isDraft,author
gh repo view --json nameWithOwner
```

With no argument, use the PR for the current branch. When no PR exists, stop and say so. Record the absolute worktree path (`git rev-parse --show-toplevel`). When the PR is a layer of a stack, fix each item on the layer that introduced the code. `/keep-fresh` carries the change up the stack.

## Step 2: Arm the watch

The watcher is `~/.claude/scripts/pr-watch.ts`, a Bun script run as a background task. It polls the PR every 20 minutes and prints nothing while there is no new feedback. It exits when there is, and the harness wakes the session. A quiet poll adds nothing to the chat. Never use `CronCreate` for this skill: every cron fire puts its prompt in the chat.

1. **Check for a running watcher.** `bun ~/.claude/scripts/pr-watch.ts status --repo <repo> --pr <PR>`. When it lists a `feedback` watcher, report its pid and add nothing.
2. **Test one poll in the foreground.** Run the arm command below with `--once` added. It must print `quiet` or `feedback`. When it prints `error`, fix the cause before you arm.
3. **Arm** with the Bash tool's `run_in_background: true`:

   ```bash
   bun ~/.claude/scripts/pr-watch.ts feedback --repo <repo> --pr <PR> --since <watermark> --on-wake "/fix-issues --tick <PR> <worktree>"
   ```

   `<watermark>` is the UTC ISO-8601 time at which the last tick started 3b. Items after it wake the watcher. The ledger drops any item a tick already handled. Add `--ignore-author <login>` for each CI status bot that posts comments.

When the watcher exits, read its output. The first line is `pr-watch feedback <repo>#<PR>: <reason>`:

| Reason | Action |
|---|---|
| `feedback` | Run the `next:` command (a tick), then arm again with the new watermark. |
| `closed` | Report open needs-discussion items. Run `/keep-fresh` Step 6 (After the merge) unless a `/keep-fresh` watcher for the PR runs, then end. Do not arm again. |
| `expired` | The 7-day cap (`--max-hours 168`) ran out. Tell Austin, and run `/fix-issues` again to renew. |
| `error` | Three polls in a row failed. Arm again once. When the next watcher also ends in `error`, report the error lines and stop. |
| `stopped` | Stop mode ran. Do nothing. |
| `already-running` | Another watcher has the PR. Report its pid. |

Tell Austin the limits: the watcher lives only in this session, it gives up after 7 days, and a wake waits while a turn runs. When the harness drops an exit notification, no watcher runs and nothing re-arms it. `status` then prints `none`.

## Step 3: Tick

### 3a: Preconditions

Do these in one Bash call that prints one word. A tick with no new feedback prints `skip-no-feedback` and writes no text reply, the same as a quiet `/keep-fresh` tick.

1. PR state is `OPEN`. When it is `MERGED` or `CLOSED`, stop the watcher, report open needs-discussion items, run `/keep-fresh` Step 6 (After the merge) unless a `/keep-fresh` watcher for the PR runs, and end.
2. The worktree exists and has the PR's head branch checked out.
3. No merge, rebase, or cherry-pick is in progress. A `/keep-fresh` merge can be mid-flight.
4. `git status --porcelain --untracked-files=no` is empty. Never stash, reset, or commit Austin's uncommitted work. Skip the tick instead.
5. `git fetch` the head. Fast-forward when the remote is ahead (a `/keep-fresh` merge or Austin's own push). When the two diverged, skip and tell Austin.

### 3b: Collect new feedback

Fetch all of it, paginated:

- Inline comments: `gh api --paginate repos/<repo>/pulls/<n>/comments`
- Review bodies: `gh api --paginate repos/<repo>/pulls/<n>/reviews`
- Conversation comments: `gh api --paginate repos/<repo>/issues/<n>/comments`
- Thread state: GraphQL `reviewThreads` (`isResolved`, `isOutdated`, full comment chain).

Drop CI status bots and comments the ledger already lists. Keep AI review bots. Keep Austin's own comments: on his own PR they are instructions. A new comment in a thread the ledger already lists is a new item that carries the thread's history.

### 3c: Trace, then classify

For every new item, before any edit:

1. Read the code the comment points at, at the PR head, not at the comment's original commit. An outdated thread can be already fixed.
2. Trace every code path the feedback touches: the callers, the callees, the other sites with the same pattern, and the tests that cover them. A comment on one line often names a defect that repeats in other files.
3. Decide whether the claim is true. A reviewer can be wrong. **REQUIRED SUB-SKILL:** apply superpowers:receiving-code-review. Reproduce a reported bug, or trace its mechanism, before calling it real.

Then put the item in exactly one bucket:

| Bucket | Test | Action |
|---|---|---|
| Fix | The claim is true, the change is clear, and one reasonable engineer would make it the same way. A confirmed bug is here even when the fix is large. | Step 3d. |
| Discuss | A product or design call, a real alternative to the reviewer's suggestion, a scope trade, a claim you believe is wrong, or a change to a contract other code already depends on. | Ledger entry with your recommendation. No edit. |
| Answer | A question, not a change request. | Verify the answer in the code. Draft the reply in the ledger. |

When you cannot decide between Fix and Discuss, it is Discuss.

### 3d: Fix

One commit per item, blocking items first.

1. **Test first.** For behavior, follow **REQUIRED SUB-SKILL:** superpowers:test-driven-development: a red test that fails for the reason the reviewer named, then the fix, then green.
2. **When no test can reach the behavior** (a rename, a comment, a type-only change, a seam no harness reaches), name the validation you used instead in the commit body and the ledger: type-check, lint, a build, a reproduction script, or a run of the app. "Looks right" is not validation.
3. Run the project's checks on every touched file: the tests next to the change, type-check, and lint at the CI warning level. Format the touched files.
4. Commit with `git commit -m ... -- <paths>`. Name the reviewer and the thread link in the body. Use the repository's commit conventions and this session's attribution lines.

After all fixes for the tick, push once, then run `/monitor-ci <PR>` with the Skill tool. Fix a CI failure that this tick's commits caused, two attempts at most, then hand back. Report a failure the pre-push head also had. Do not fix it under this skill.

### 3e: When a fix goes wrong

In three cases, stop the item and move it to Discuss:

- The red test will not fail for the reason the reviewer named.
- The fix breaks other tests, and the repair needs a design choice.
- Two attempts did not pass the checks.

Revert any uncommitted edits for that item with `git restore -- <paths>` for the files you changed. Never discard work you did not write.

## Step 4: Ledger

Keep one file per PR at `~/.claude/local/fix-issues/<owner>-<repo>-<PR>.md`. It survives compaction and session restarts. One row per item:

| Field | Content |
|---|---|
| Link | Bare URL: `#discussion_r<id>`, `#issuecomment-<id>`, or `#pullrequestreview-<id>`. |
| Reviewer | Login. |
| Bucket | fix, discuss, or answer. |
| Status | fixed `<short SHA>`, pending, or declined with the reason. |
| Validation | The red test name, or the check that stood in for it. |
| Draft reply | The reply text, in Austin's voice per `/write-like-austin`, with the `Posted by Claude on behalf of @<handle>` line first. |

## Step 5: Report

After a tick that did something, print:

- PR URL and the pushed head SHA.
- Each fixed item: bare link, commit SHA, one line on the fix, and its validation.
- **Needs your call**: each Discuss item with the trade and your recommendation. Put these first when any exist.
- Each Answer item with its draft reply.
- CI result from `/monitor-ci`.
- The watcher's state: re-armed with its watermark, or stopped and why.

Re-list open Discuss items in every report until Austin decides them. Never let one drop silently.

## Red flags

Stop when you notice one of these thoughts:

- "The answer is ready, so I will post the reply." Draft it. Austin posts or tells you to.
- "The reviewer is obviously right." Trace the code first.
- "This is too small for a test." Use a test, or name the check that replaced it.
- "I will rebase to keep history clean." Merge only. Never force-push.
- "This one is close enough to a fix." When in doubt, it is Discuss.
