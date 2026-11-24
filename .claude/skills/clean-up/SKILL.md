---
name: clean-up
description: Use when a pull request merged or closed and its worktree, DerivedData, watchers, or session are still around -- "/clean-up", "clean up after the merge", "the PR merged, tidy up", "remove this worktree", or a /keep-fresh or /fix-issues watcher that exited `closed`. Also use when disk-sweep lists a worktree under "needs you:". Not for general disk cleanup. The scheduled disk-sweep run covers that.
argument-hint: "[<PR number> | <worktree path>]"
---

# Clean Up

Close out a finished pull request (PR): stop its watchers, remove its worktree and DerivedData, then offer to archive the session. One question covers the whole cleanup. Nothing is deleted without the user's yes.

`disk-sweep` (`~/.claude/scripts/disk-sweep.ts`) owns the checks and the removal. It removes only worktrees under `/.claude/worktrees/` or a session `/scratchpad/`, only through `git worktree remove` without `--force`, and it refuses a worktree with leftover files, unpushed commits, a lock, or an open PR. Numbered checkouts are reused, never removed. It reports them as `not managed`.

## Step 1: Find the worktrees

- With a PR number: the worktree of its head branch (`git worktree list` in the repository). In a stack, every layer's worktree and the stack worktree.
- With a path: that worktree.
- With no argument: the session's working directory.

## Step 2: Stop the watchers

```bash
bun ~/.claude/scripts/pr-watch.ts status --repo <repo> --pr <PR>
bun ~/.claude/scripts/pr-watch.ts stop --repo <repo> --pr <PR> --kind <feedback|fresh>
```

Stop each one that runs. A watcher left running holds the worktree and wakes the session for nothing.

## Step 3: Inspect

```bash
bun ~/.claude/scripts/disk-sweep.ts inspect --worktree <worktree>
```

Read every leftover file it lists before you recommend anything: `head` for files, `ls` and `du -sh` for directories. A leftover can be the only copy of a result.

## Step 4: Ask one question

When the user can be away (a watcher woke the session), send `thumper send --kind attention --body "PR <PR> merged: cleanup ready"` first. Exit codes from `thumper`, including 127, do not matter.

Show the inspect output, then one recommendation per blocker:

| Inspect says | Recommend |
|---|---|
| `ready: yes` | Remove the worktree and its DerivedData. |
| `dirty` | Per leftover: keep (copy to `~/Notes/<topic>/`) or drop. The command you hand over must copy the keepers **and delete every leftover**, then remove. Without the delete, `remove` exits 1 with `blocked: dirty`. |
| `unpushed` | List the commits. Push them to a branch, or drop them after the user says they can go. |
| `locked` | Name the lock. Offer no removal. |
| `pr-open` | Stop. The PR is not finished. |
| `not managed` | Nothing to remove. Offer only the archive. |

The user runs the deletes. `rm` is not yours to run. Give one chained command that keeps, deletes, and removes in order:

```bash
! mkdir -p ~/Notes/pdf-fonts && cp -R <wt>/Tools/parity/results/run-3 ~/Notes/pdf-fonts/ && rm -rf <wt>/Tools/parity/results/run-3 <wt>/Backend/services/app/zzProbe.test.ts && bun ~/.claude/scripts/disk-sweep.ts remove --worktree <wt>
```

Ask with `wrap_up`. The two buttons are always these, in this order:

| Case | ask | Buttons |
|---|---|---|
| `ready: yes` | "Clean up PR <PR>?" | `Clean up`, `Clean up and archive` |
| A command to hand over | "Run the command above, then pick one." | `Ran it, clean up`, `Ran it and archive` |
| `not managed` | "Archive this session?" | `Archive`, `Keep open` |
| This session has other open work (another PR, an unanswered question) | Same as the rows above | Drop the archive button. Name the open work. |

## Step 5: Remove, then archive when asked

1. Run `disk-sweep remove` when it has not run yet. Exit 1 means a blocker came back: report it and stop.
2. Check with absolute paths only: `git -C <bare repo> worktree list` must not list the worktree, and `test -e <wt>` must fail. The session's working directory is often inside the removed worktree, so never depend on it. Report a worktree that is still there, and stop.
3. **`Clean up`:** report what was removed and end the turn.
4. **`Clean up and archive`:** report what was removed in a short message, then call `mcp__ccd_session_mgmt__archive_session` with `session_id: "self"` and `reason: "PR <PR> merged, cleaned up"`. Load it with ToolSearch when it is deferred. The conversation ends with that call, so make it the last call. When the call is refused or the session is still working, end with `wrap_up` and the `archive` app action as the first button.

## Common mistakes

- Handing over a command that copies leftovers but does not delete them. `remove` then fails.
- Running `git worktree remove --force` or deleting leftovers yourself to save the user a step.
- Running a shell command after the remove, from a working directory that no longer exists.
- Asking about the archive in a second question. The archive is the second button of the one cleanup question.
- Archiving before the check in Step 5 passed.
- Treating low disk space as permission to delete files the user has not seen.
