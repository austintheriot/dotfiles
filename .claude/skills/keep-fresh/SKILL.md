---
name: keep-fresh
description: Keep a finished pull request mergeable and green while it waits for review. Arms a quiet background watcher that checks the branch every hour for merge conflicts with its base and wakes the session only when there is work. On a conflict, it merges the latest base and resolves the conflicts. Also merges the latest base every morning at 5am, even with no conflicts. After each merge it pushes and runs /monitor-ci until CI passes. It retries a flaky failure with a fresh merge of the base, or with the CI retry command as a last resort. Project specifics load from an optional machine-local file. Triggers -- "keep this fresh", "keep the PR up to date", "babysit this branch", "keep merging staging", "/keep-fresh".
argument-hint: "[<PR number | PR URL>] | --stop [<PR>] | --tick <conflicts|daily> <PR> <worktree path>"
---

# Keep Fresh

Keep one pull request (PR) up to date with its base branch until it merges. Run this skill after the work on a PR is done. A quiet background watcher (Step 2) checks the branch and wakes the session only for these two tick types:

| Tick | Default timing | What it does |
|---|---|---|
| `conflicts` | checked hourly | Fetch the base. When a merge of the base into the branch conflicts, merge it now and resolve the conflicts. |
| `daily` | first check after 4:57am local | Merge the latest base, conflicts or not. |

After each merge that changes the branch, push and run `/monitor-ci` until CI passes.

When the PR is one layer of a stack of PRs, the watcher and each tick cover the whole stack, from the trunk up to the tip. A tick on the tip alone never sees the bottom layer drift behind the trunk.

## Step 0: Load the optional project file

Read `~/.claude/local/keep-fresh.md` when it exists. Use the section whose `Repo` matches `gh repo view --json nameWithOwner`. A missing file or a missing section is not an error. The defaults below apply.

A section can set:

- **Base branch**: the trunk. Overrides the PR's `baseRefName`. In a stack, it applies to the bottom layer only.
- **Remote**: default `origin`.
- **Schedules**: the conflict-check interval in minutes and the daily merge time (`HH:MM`).
- **Conflict rules**: files to regenerate instead of hand-merging (lockfiles, codegen output), and the command that regenerates each.
- **Verify commands**: what to run after a conflict resolution, before the merge commit.
- **Push rules**: extra limits on push. Force-push is forbidden here whether or not the file says so.
- **Retry notes**: project facts about flaky jobs and preview builds.

`/monitor-ci` loads its own CI config. Do not copy CI facts into the keep-fresh file.

## Modes

- **Start** (`/keep-fresh [PR]`): Step 1, then one tick of type `conflicts` at once, then Step 2.
- **Tick** (`/keep-fresh --tick <conflicts|daily|needs-merge> <PR> <worktree>`): the watcher's exit output names this command (Step 2). Run Step 3, then arm the watcher again. `needs-merge` (a stack layer lacks its parent's tip) runs as `conflicts`. In a stack, `<PR>` is the tip.
- **Stop** (`/keep-fresh --stop [PR]`): `bun ~/.claude/scripts/pr-watch.ts stop --repo <repo> --pr <PR> --kind fresh`, and report the result. In a stack, stop the watcher keyed by the tip.

## Step 1: Resolve the PR

```bash
gh pr view <PR> --json number,url,state,headRefName,baseRefName,isDraft
```

With no argument, use the PR for the current branch. When no PR exists, stop and say so.

Record the absolute path of the worktree (`git rev-parse --show-toplevel`). Every tick runs in that path, because a wake runs in whatever directory the session is in at that time.

### Stacks

The trunk is the project file's base branch, else the repository default branch (`gh repo view --json defaultBranchRef`). The PR is in a stack when its base is not the trunk and the walk below reaches the trunk.

1. **Walk down.** Find the open PR whose head is the current base: `gh pr list --head <base> --state open --json number,headRefName,baseRefName`. Repeat until the base is the trunk. When a base is not the trunk and has no open PR, the PR is not in a stack. Treat it as a single PR.
2. **Walk up.** Find the open PR whose base is the current head: `gh pr list --base <head> --state open --json number,headRefName,baseRefName`. Repeat while exactly one exists. The last layer is the tip. When a layer has two or more open children, stop the walk up at that layer and say so.
3. **Record the chain** bottom to top: PR number, head branch, and parent branch for each layer. Report it in the start report.
4. **Record a worktree per layer.** `git worktree list --porcelain` names the worktree that has a branch checked out. Each layer with no worktree of its own uses the stack worktree, which is the worktree recorded above. Record the branch that the stack worktree has now, so that each tick can switch it back.

A stack that a rebase tool keeps fresh (a sync-managed stack) never gets a merge-up, because a merge-up duplicates history at the next rebase. When the project file names a **Sync tool** for that case, run the stack in sync mode (Step 3s). When it names none, hand back at Start.

## Step 2: Arm the watcher

The watcher is `~/.claude/scripts/pr-watch.ts`, a Bun script run as a background task. Every hour it runs the cheap part of 3a and 3b itself: PR state, worktree branch, operation in progress, dirty tree, `git fetch` of the trunk, the ancestor check, and `git merge-tree`. It prints nothing while every check is a silent skip, and exits when a tick has work. The harness then wakes the session. A quiet hour adds nothing to the chat. Never use `CronCreate` for this skill: every cron fire puts its prompt in the chat.

1. **Check for a running watcher.** `bun ~/.claude/scripts/pr-watch.ts status --repo <repo> --pr <PR>`. When it lists a `fresh` watcher, report its pid and add nothing. In a stack, a watcher keyed by a lower layer races the tip's: stop it, then arm the tip's.
2. **Test one poll in the foreground.** Run the arm command below with `--once` added. It must print `quiet`, or a reason from the table below. When it prints `error`, fix the cause before you arm.
3. **Arm** with the Bash tool's `run_in_background: true`:

   ```bash
   bun ~/.claude/scripts/pr-watch.ts fresh --repo <repo> --pr <PR> --worktree <worktree> --branch <worktree branch> \
     --trunk <base> --layers <head> --remote <remote> --on-wake "/keep-fresh --tick {reason} <PR> <worktree>"
   ```

   - Single PR: `--trunk` is the base, and `--layers` is the head branch.
   - Stack: `--trunk` is the trunk, `--layers` is every layer's branch bottom to top, comma-separated, and `--branch` is the stack worktree's recorded branch. Key the watcher by the tip PR.
   - Add `--interval-min <N>` and `--daily <HH:MM>` when the project file sets schedules.
   - After a `worktree` wake, arm with `--quiet-worktree`, so the watcher waits silently until the branch is back.

When the watcher exits, read its output. The first line is `pr-watch fresh <repo>#<PR>: <reason>`:

| Reason | Action |
|---|---|
| `conflicts`, `daily`, `needs-merge` | Run the `next:` command (a tick), then arm again, unless the tick handed back with "do not arm the watcher again" (3a step 1, 3c step 4, Important). |
| `closed` | Run the tick. Its 3a step 1 reports, runs Step 6, and ends. Do not arm again. |
| `worktree` | Notify `attention` once (3a step 2), then arm again with `--quiet-worktree`. |
| `expired` | The 7-day cap ran out. Tell the user, and run `/keep-fresh` again to renew. |
| `error` | A `git merge-tree` error, or three polls in a row that failed. Arm again once. When the next watcher also ends in `error`, report the error lines and stop. |
| `stopped` | Stop mode ran. Do nothing. |
| `already-running` | Another watcher has the PR. Report its pid. |

The watcher reads local branch refs and does not fast-forward them (3a step 5 stays in the tick). In a stack it checks only the stack worktree for a dirty tree or an operation in progress. A layer worktree that blocks the tick makes the next poll wake again.

Tell the user three limits in the start report:

- The watcher lives in this session only. Run `/keep-fresh` again in a new session.
- It gives up after 7 days (`--max-hours 168`). Run `/keep-fresh` again to renew it.
- A wake waits while a turn runs. When the harness drops an exit notification, no watcher runs and nothing re-arms it. `status` then prints `none`.

## Step 3: Tick

Run every command in the recorded worktree. Do the checks in order. A skipped tick sends no notification unless the check says so.

### Stack ticks

In a stack, run 3a to 3d once per layer, bottom to top, then 3e once. In those steps, `<head>` is the layer's branch and `<base>` is its parent: the trunk for the bottom layer, the layer below for every other layer.

- **Walk the chain again from the tip** (Step 1) at the start of each tick. When the bottom layer merged, drop it. The next layer becomes the bottom. When GitHub did not retarget that layer's PR to the trunk, follow the project file's retarget rule. Without one, skip and notify `attention`.
- **Use each layer's own worktree** when it has one. Otherwise use the stack worktree. Before the stack worktree switches with `git switch <head>`, it must pass 3a steps 3 and 4. At the end of the walk, switch it back to its recorded branch, also when the walk stops early.
- **Push each layer (3d) before the next layer merges it.** The next merge reads `<remote>/<base>`.
- **A skip or a hand-back on a layer stops the walk.** Do not merge a parent that skipped or handed back into the layers above it.

### Quiet ticks

Most ticks find no work. The watcher absorbs most of them, so they never reach the chat. A tick that still finds no work (the state changed between the poll and the wake) must leave nothing in the chat but the wake itself.

- Run all of 3a and 3b in one Bash call. Chain the commands so that the call prints one word: the outcome (`skip-up-to-date`, `skip-clean`, `skip-dirty`, `skip-in-progress`, `merge`, or the name of the failed check). Use a short description such as "Check PR for base changes".
- In a stack, the same one call checks every layer and prints one word for the chain. Print the outcome of the layer that stopped the walk. Otherwise print `merge` when any layer needs a merge, else `skip-up-to-date`.
- When the outcome is a silent skip, write no text reply. No status line, no summary, no "nothing to do". Do not update a task list. When the harness requires a closing wrap-up, send a recap with no question and no buttons, so the app draws no box.
- A silent skip is: base already in `HEAD`, a clean merge on a `conflicts` tick, an operation in progress (3a step 3), and a dirty tree (3a step 4).
- Everything else is not quiet: a merged or closed PR, a worktree problem, a divergence, a merge-tree error, and every merge. Report those as the steps below say.

### 3a: Preconditions

1. **PR state.** `gh pr view <PR> --json state,baseRefName`. When the state is `MERGED` or `CLOSED`, report, run Step 6, and end. Do not arm the watcher again. When the base changed (a parent PR of a stack merged and the PR was retargeted), use the new base from now on. In a stack, a merged or closed tip ends the watch. A closed layer, or a merged layer above an open one, breaks the chain: do not arm the watcher again, and notify `attention`.
2. **Worktree.** The path must exist and `git branch --show-current` must equal the PR's head branch. In a stack, a layer's own worktree must have its branch, and the stack worktree must have its recorded branch when the tick starts. When either fails, skip and notify `attention` once: the user moved or switched the worktree.
3. **No operation in progress.** When `git rev-parse -q --verify MERGE_HEAD` succeeds, or a rebase or cherry-pick is in progress, skip. Someone else is in the middle of an operation.
4. **Clean tree.** `git status --porcelain --untracked-files=no` must print nothing. When the user has uncommitted changes, skip. Never stash, reset, or commit the user's changes.
5. **Sync with the remote branch.** `git fetch <remote> <head> <base>`. When the remote head is ahead of `HEAD`, run `git merge --ff-only <remote>/<head>`. When the two diverged, skip and notify `attention`. Do not resolve a divergence by force.

### 3b: Decide

```bash
git merge-tree --write-tree --quiet HEAD <remote>/<base>
```

Exit 0 means a clean merge. Exit 1 means conflicts. Any other exit is an error: report it and skip.

| Tick | `<remote>/<base>` already in `HEAD` | Clean | Conflicts |
|---|---|---|---|
| `conflicts` | skip | skip | merge (3c) |
| `daily` | skip | merge (3c) | merge (3c) |

Check "already in `HEAD`" with `git merge-base --is-ancestor <remote>/<base> HEAD`.

In a stack, the table applies to the bottom layer only. Every layer above it merges its parent whenever `<remote>/<base>` is not in `HEAD`, on both tick types, clean or not. A parent that changed this tick must reach the layers above it. Otherwise those layers diverge from what will merge.

### 3c: Merge

Merge the base into the branch. Never rebase the branch, because a rebase needs a force-push.

```bash
git merge --no-edit <remote>/<base>
```

For each conflicted file:

1. Read both sides and the history behind each side (`git log --oneline <merge-base>..<remote>/<base> -- <file>`, and the same for `HEAD`). Find what each side meant to do.
2. Keep both intents. Do not take one side wholesale unless the other side's change is already present or is obsolete. State which case it is.
3. For a file the project file lists as generated, take the base version, run its regenerate command, and stage the result.
4. A resolution can need a product or design decision that the code does not answer. In that case, run `git merge --abort` and do not arm the watcher again. Then notify `attention` with the file and the two intents. A guessed resolution in a merge commit is hard for a reviewer to find.

After all conflicts are resolved, run the project file's verify commands. Without a project file, run the checks the repository documents for the areas the conflicted files touch (type-check, lint, the tests next to the changed code). When a check fails because of the resolution, fix the resolution. When you cannot get the checks to pass in two attempts, abort the merge and hand back as in step 4.

Commit the merge with the repository's commit conventions and this session's attribution lines. Name the conflicted files and how each was resolved in the commit body. A clean merge keeps git's default message.

### 3d: Push

```bash
git push <remote> <head>
```

Never pass `--force`, `--force-with-lease`, or `--no-verify`. When the push is rejected because the remote moved, go back to 3a step 5 once. When it is rejected a second time, skip and notify `attention`. When a pre-push hook fails, treat the failure as a verify failure (3c).

### 3e: Watch CI

Invoke `/monitor-ci <PR>` with the Skill tool. A keep-fresh run is standing authorization for the actions below. Do not ask before each one.

| `/monitor-ci` result | Action |
|---|---|
| Green, or green except a manual gate | Report. Never approve a gate. |
| Infrastructure failure or flake | Retry (Step 4). |
| Real failure that the same job did not have on the pre-merge head | The merge caused it. Fix it in a new commit, run the verify commands, push, and watch again. Two fix attempts at most, then hand back. |
| Real failure that the pre-merge head also had | Not caused by the merge. Report it and hand back. Do not fix it. |

To tell whether the merge caused a failure, compare the job with the same job on the last pipeline for the pre-merge commit. When no such pipeline exists, say so and treat the failure as caused by the merge.

A tick that pushes while a watch is still running starts a new pipeline. Stop the old watch and watch the new head.

In a stack, run one `/monitor-ci <PR>` for each layer that got a push this tick, bottom first. Name the layers you watched in the report. A fix commit on a lower layer is a new push: walk the layers above it again before you watch them.

## Step 3s: Sync-mode tick

A sync-managed stack replaces 3b to 3d with the project file's sync tool. The tool rebases every layer onto its parent and pushes the stack with its own lease. 3a still applies to the stack worktree, except step 5: the tool fetches and reconciles the remote itself. The same quiet-tick rules apply.

1. **Decide.** Fetch the trunk. When `<remote>/<trunk>` is already in the bottom layer and each layer contains its parent's tip, skip. On a `conflicts` tick, run `git merge-tree --write-tree --quiet <bottom> <remote>/<trunk>` and skip on exit 0. A `daily` tick syncs whenever the trunk moved.
2. **Sync.** Run the tool's sync command. On success, go to 3e.
3. **Conflicts.** When the sync stops on a rebase conflict, run the tool's rebase command. Resolve each stop with the 3c rules (keep both intents, regenerate generated files, run verify commands), stage, and run its continue command. Then run its push command. When a conflict needs a decision, run its abort command and hand back as in 3c step 4.
4. **Lease failure.** When the push lease fails because the remote moved, run the sync again once. When it fails a second time, skip and notify `attention`. Never fall back to a hand-typed force-push.

A sync rewrites the layers, so a fix commit after a CI failure (3e) goes on the lowest layer it belongs to, followed by another sync. Step 4's fresh merge becomes a fresh sync.

## Step 4: Retry a flaky failure

Prefer a fresh merge to a plain rerun. A new base commit can carry the fix for the flake, and the new pipeline tests the code that will actually merge.

1. `git fetch <remote> <base>`. When `<remote>/<base>` has commits that `HEAD` does not have, run 3c and 3d, then 3e.
2. Otherwise, run the retry command from the `/monitor-ci` config for the failed workflow, then resume the watch.

In a stack, a fresh merge for a layer is a walk from the bottom up to that layer.

Retry one failure at most three times in total. When the same job fails the same way three times, stop and hand back: a failure that repeats is a signal, not noise.

## Step 5: Report

At the end of each tick that did something, print:

- PR URL, the tick type, and the merged base commit (short SHA).
- The conflicted files and how each was resolved, or "clean merge".
- CI outcome, retries used, and any manual gate by name.
- The watcher's state: re-armed, or stopped and why.

In a stack, print these lines for each layer that did something, bottom to top, and name the layer that stopped the walk.

Send one notification at the end of a tick that merged or handed back, when `thumper` is installed. Use `attention` when the user must act and `info` otherwise:

```bash
thumper send --kind info --body "PR 123: merged base, CI green"
```

A non-zero exit, including 127, is not an error. Ignore it. A tick that skipped sends nothing, except where 3a says to notify.

## Step 6: After the merge

The watcher is the merge watch: it exits `closed` within one poll of the merge. Then offer to clean up the PR's worktree, so a finished PR leaves nothing on disk. `/fix-issues` runs this step too.

1. **Stop the other watchers of the PR.** `bun ~/.claude/scripts/pr-watch.ts status --repo <repo> --pr <PR>`, then `stop` each one that runs.
2. **Inspect each worktree of the PR.** In a stack, inspect each layer's worktree and the stack worktree.

   ```bash
   bun ~/.claude/scripts/disk-sweep.ts inspect --worktree <worktree>
   ```

   It prints the PR state, `ready: yes` or the blockers, the leftover files, the unpushed commits, and the DerivedData folders that point into the worktree. A `not managed` result is a reused checkout (a numbered worktree). Offer nothing for it.
3. **Offer the cleanup as one question**, with the inspect output above it. Send `thumper send --kind attention --body "PR <PR> merged: worktree cleanup ready"` first, because the user is often away when the merge lands.
   - `ready: yes`: offer removal of the worktree and its DerivedData.
   - `dirty`: list the leftover files. Recommend where each one goes: copy notes and results worth keeping to `~/Notes/`, and drop the rest. Never delete a leftover file without the user's yes. On a yes, give the user one chained command that deletes them, then remove the worktree.
   - `unpushed`: list the commits. Offer a push to a new branch, or removal after the user confirms that the commits can go.
   - `locked`: name the lock reason. Do not offer removal.
4. **On a yes, remove as the last command of the turn:**

   ```bash
   bun ~/.claude/scripts/disk-sweep.ts remove --worktree <worktree>
   ```

   The session's working directory is often inside the worktree, so run nothing after it. Exit 1 means a blocker came back. Report it and stop.

Without an answer, nothing is removed. The weekly `disk-sweep` run lists the finished worktree under `needs you:` until someone decides.

## Important

- **Project specifics live in `~/.claude/local/keep-fresh.md`, never in this file.** CI specifics live in the `/monitor-ci` config.
- **Merge, never rebase. Never force-push.** The PR's review threads and the reviewers' local copies depend on history that does not change. The one exception is a sync-managed stack whose project file names a sync tool (Step 3s): the tool rebases and pushes with its own lease, and nothing else does.
- **In a stack, keep the whole chain fresh.** The bottom layer drifts behind the trunk while the tip reports "up to date". One watcher per stack, keyed by the tip.
- **Never touch the user's uncommitted work.** A dirty tree skips the tick.
- **A quiet check never reaches the chat.** The watcher absorbs it. A tick that still finds no work is one Bash call with no text reply. See "Quiet ticks".
- **Hand back instead of guessing.** Four cases go to the user: a conflict that needs a decision, a verify failure after two attempts, a third same flake, and a failure the merge did not cause. When the next tick will fail the same way, do not arm the watcher again at the hand-off.
