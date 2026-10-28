---
name: re-dev-qa
description: Use when the user asks to re-check, re-verify, or re-run Dev QA on a pull request after its author pushed fixes. The user already submitted a review on an earlier head. Not for a first review of a pull request. Run /draft-review for that.
argument-hint: "<PR number | PR URL> [--earlier-head <sha>]"
---

# Re-check Dev QA

Re-check only the behavior that the user's earlier review found broken, on the new head. Do not run the Test Steps again. Do not look for new defects.

Four things share the work:

| Part | Owns |
|---|---|
| This skill | Reading the earlier review and the replies, the scope, the per-thread code check, the one question, and the report. |
| `/dev-qa --verify` | The target proof, the driving, the evidence, and the confirm stage for each earlier repro. |
| `draft-review` | The merge, the uploads, and the pending review. Its README is `~/tools/draft-review/README.md`. |
| `~/.claude/local/dev-qa.md` | The project facts: the builds, the test environments, real input, and private data in frames. |

**Read first:** `~/.claude/skills/draft-review/SKILL.md`, `~/.claude/rules/outside-pr-review.md`, and `~/.claude/local/dev-qa.md`. The draft-review rules and its exit code tables apply here without change. This skill names only what is different.

## Rules for this skill

1. **This skill never publishes.** It never submits a review, sets a review event, replies to a thread, resolves a thread, or re-requests a review.
2. **One approval covers one `draft-review create`.** Ask one question. Run `create` only after an answer that approves it.
3. **Agents never publish.** An agent writes files and returns their paths. An agent never runs `draft-review add` or `draft-review create`.
4. **The scope is the earlier broken behavior only.** Do not run a Test Steps step that passed on the earlier head. Do not play freely. Do not report a new defect that is outside an earlier finding. When you see one by chance, put one line in the local summary, and do not post it.
5. **Check what the author says is fixed, and what the new commits touch.** A declined thread gets a report line and no check. When the diff from head A to head B touches an item with no reply, check it. Its report line names the missing reply. An untouched item with no reply gets a report line and no check.
6. **Mutation checks run in their own worktree.** Never edit a file in a worktree that a build under test reads.

## Process

### 1. Scope

Resolve the pull request, its head (head B, full SHA), and its base, as `/draft-review` step 1 says. Resolve the signed-in login.

Find the earlier review. It is the latest review by the login with a state other than `PENDING` and a `commit_id` other than head B:

```bash
gh api "repos/<owner>/<repo>/pulls/<n>/reviews" --paginate \
  --jq '[.[] | select(.user.login == "<login>" and .state != "PENDING" and .commit_id != "<head B>")] | last | {id, commit_id, submitted_at, body}'
```

Its `commit_id` is the earlier head (head A). When the invocation has `--earlier-head <sha>`, use that SHA as head A, and use the latest such review whose `commit_id` is head A. A commit that the user names in the request counts as `--earlier-head`.

When one of these is true, stop and tell the user:

- No submitted review by the login exists. Tell the user to run `/draft-review`.
- No commit follows head A. The author pushed no new commit.
- The login already submitted a review on head B. The re-check can be done already. Name that review, and ask the user before you continue.
- A pending review by the login exists that `draft-review` has no record of. Follow `/draft-review` step 1.

Run `draft-review clear --pr <n> --head <head B>`, and handle its exit codes as `/draft-review` step 1 does. Make the run folder `<scratchpad>/draft-review/<n>-<first 12 characters of head B>/`. The steps below call it `<dir>`.

### 2. Read the earlier review and the replies

Read these:

```bash
gh api "repos/<owner>/<repo>/pulls/<n>/comments" --paginate
gh api "repos/<owner>/<repo>/issues/<n>/comments" --paginate
git fetch origin <head A> <head B>
git log --oneline <head A>..<head B>
```

The threads are the review comments whose `pull_request_review_id` is the earlier review id. The replies are the comments whose `in_reply_to_id` is a thread id. Also read the pull-request comments by the author after the review's `submitted_at`.

When the store still holds the earlier contributions, read them: `~/.cache/draft-review/<owner>/<repo>/<n>/<head A>/*.json`. They hold each finding's `behavior` and its repro. When the store has no folder for head A, use the text of the earlier review.

When head A is not an ancestor of head B, the author rebased. Say so in the local summary. Limit each diff to the files of the thread.

### 3. Build the item list

Write `<dir>/items.json`. Make one item for each thread, and one for each earlier Dev QA item: a Test Steps step with a `FAIL` line, and a review finding that Dev QA reproduced. A reproduced review finding that has a thread is one item, not two.

Give each item one class from the author's replies. A Dev QA item takes the class of the thread for the same finding. A Dev QA item with no thread takes its class from the author's pull-request comments. When no reply or comment names an item, its class is `touched` or `no-reply`:

- A thread is touched when the diff from head A to head B changes the file of its anchor.
- A Dev QA item is touched when the diff changes a file that its finding cites. A Test Steps `FAIL` with no finding is touched when the diff changes any file that is not documentation.

| Class | Means | Code check | Dev QA |
|---|---|---|---|
| `fix-claimed` | The author says that a commit fixes it. | Yes, for a thread. | Yes, for a Dev QA item. |
| `declined` | The author says that it will not be fixed, or that it is out of scope. | No | No |
| `touched` | The author did not answer it, and the diff touches it. | Yes, for a thread. | Yes, for a Dev QA item. |
| `no-reply` | The author did not answer it, and the diff does not touch it. | No | No |
| `open` | The author asked a question or started a discussion. | No | No |

For a `declined`, `no-reply`, or `open` item, the report line quotes or links the reply and says that the item was not checked. That line goes in `handback` and in the local summary. It is not posted.

A `touched` item gets the same checks as a `fix-claimed` item. Its report line also says that the author did not reply. In the steps below, "a checked item" means a `fix-claimed` or `touched` item.

When no item is `fix-claimed` or `touched`, show the item list to the user and stop.

### 4. Dispatch the checks

Dispatch the two agents in one message, so that they run at the same time. Use the `general-purpose` agent type and the model rule from `/draft-review` step 2. Dispatch only the agents that have items. Each prompt says:

- The user is not reachable. Do not ask a question. Put each item that needs the user in `handback`.
- Do not run `draft-review`. Do not upload. Do not create, edit, or reply to a review or a comment on GitHub.
- Reply with only the path of the file you wrote, or `none:` and the reason.

**Code check agent.** It writes `<dir>/threads.json`. Its prompt gives the path of `items.json`, head A, head B, and these instructions:

1. Make a detached worktree at head B under `<dir>/code-check-worktree`. Work only there. Install the dependencies with the project's own install command. Remove the worktree at the end.
2. For each checked thread, read the thread and the reply. Diff head A to head B over the files of the thread. Decide `fixed`, `partly-fixed`, or `not-fixed`. Cite `path:line` at head B for each decision.
3. Find the test scripts in the project's own files (`package.json`, `CLAUDE.md`, a `Makefile`). Run the tests that the fix touches with those scripts. Record the command and the counts.
4. For each fix, make one mutation at a time: revert the fix hunk, run the same tests, and record the tests that fail. Restore the file with `git checkout -- <path>`, and check that `git status --porcelain` is empty before the next mutation. Run the mutation also for a fix that came with no new test.
5. When its mutation fails one test or more, the fix is pinned. When its mutation leaves every test green, the fix is not pinned.
6. Some threads asked for a test, not for a code change. For such a thread, mutate the production code that the new test asserts. The new test must fail. Never mutate the test itself.

The shape of `threads.json`:

```json
{"head": "<head B>", "earlierHead": "<head A>",
 "threads": [{"id": "<thread comment id>", "result": "fixed" | "partly-fixed" | "not-fixed",
   "evidence": ["<path:line>: <what it shows>"], "tests": {"command": "<command>", "passed": 16, "failed": 0},
   "mutations": [{"name": "M1", "change": "<one line>", "failingTests": ["<test name>"]}],
   "pinned": true, "note": "<one or two sentences>"}],
 "handback": []}
```

**Dev QA agent.** First write `<dir>/recheck.json` as `{"findings": [...]}`, with one entry for each checked Dev QA item. Keep the earlier `id`, `kind`, `title`, and `anchor`. Put the earlier symptom in `behavior`. Put the earlier repro steps in `body`, word for word, with the account, the window size, and the input type that the earlier run needed. When the earlier repro needed real OS input, say so in `body`.

The agent runs `/dev-qa <n> --verify <dir>/recheck.json --contribution <dir>/recheck-verify.json`. Its prompt adds one line: "Put one `handback` line that starts with `Build:` and names the build, the checkout it came from, and its commit." `/dev-qa` picks the build that the project file allows, and a local build of head B is valid. A local build comes from a checkout at head B, never from `<dir>/code-check-worktree`.

Wait for every agent. Do not poll them.

### 5. Check the results

Resolve the head again. When it is not head B, or when a result file names another head, stop and tell the user. Do not run `add`, `show`, or `create`.

Map each Dev QA verdict to a step verdict:

| `dev-qa-verify` result | Step verdict |
|---|---|
| `not-reproduced` | `PASS`. The earlier symptom did not appear. |
| `reproduced` | `FAIL`. The earlier symptom is still there. |
| `not-reachable` | `INCONCLUSIVE`, with the cause from the `note`. |

Open every frame that the results cite. Read the contact sheets of every video. Check each one against the private-data rules of the project file. Do not cite a frame or a video that shows private data. Replace it, or describe the result in text.

Never run `draft-review add` on `recheck-verify.json`. Its verdicts answer findings that no contribution for head B holds, so `add` refuses it. This skill turns the verdicts into its own contribution.

### 6. Write the contributions

**Dev QA part.** Write `<dir>/dev-qa.json` as `kind: "dev-qa"`, with the `platform` from the project file. Its `body` has these parts, in this order:

1. `## Dev QA re-check`
2. One paragraph: the result, the build, and the commit.
3. One `<details>` block. The `<summary>` is `Re-check of the earlier findings: <rollup with counts>`. Inside, one line for each item: its number, its verdict in plain words, and what was checked. Put the video and the screenshots after the lines, as the project file says.
4. One line: "Only the earlier findings were re-checked. The Test Steps that passed on <short head A> were not run again."

Set `status` from the checked items only. Every item `PASS` gives `passed`. Any `FAIL` gives `failed`. Otherwise the status is `incomplete`, with a `reason`. An item that was not checked does not count. Put the cited paths in `uploads`. Keep `comments` and `findings` empty.

**Code part.** When a thread is `partly-fixed` or `not-fixed`, or a fix is not pinned, write `<dir>/review.json` as `kind: "code-review"`. Otherwise write no code part. Its `body` lists each `partly-fixed` or `not-fixed` thread: a link to the thread, the result, and the `path:line` evidence. For each fix that is not pinned, the `body` has one short line: a link to the thread, and "Fixed, but no test fails when the fix is removed (`<path:line>`)." Keep `comments` and `findings` empty.

Put these lines in `handback` of the Dev QA part:

- The scope: "Re-check scope: the earlier broken behavior only."
- One line for each thread that is `fixed`, with its evidence.
- One line for each fix that is not pinned, with the mutation that left every test green. The code part also posts it.
- One line for each `declined`, `no-reply`, or `open` item, and one line for each `touched` item that says the author did not reply.
- The `Build:` line from the Dev QA agent.

### 7. Show, ask, create

Run `draft-review add` on each contribution that you wrote. Then follow `/draft-review` step 5: `show`, print the whole output, ask "Create the pending review?", and on approval run `draft-review create --pr <n> --head <head B>`.

Before the question, print the thread table in chat. Give each thread its class, its result, and the pin result of its fix.

When the user is away, the run ends at the question. A request to finish fast is not an approval.

## Red flags

Stop and re-read the rule it breaks:

- A Test Steps step that passed on head A runs again.
- A free-play session, or a new defect in the posted text.
- A code check or a Dev QA run on a `declined`, `no-reply`, or `open` item.
- A mutation in the worktree that a build under test reads.
- A mutation left in place, or two mutations at one time.
- A `fixed` result with no `path:line` evidence.
- An unpinned fix reported as pinned, or left out of the posted code part.
- A `touched` item that was not checked.
- `draft-review add` on `recheck-verify.json`.
- A frame or a video cited before you looked at it for private data.
- The run continues after the head moved.
- A post, a reply, a resolved thread, or a `create` before the answer to the question.
