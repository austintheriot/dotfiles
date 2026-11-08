---
name: iterate
description: Long, unattended hill-climb on one measured number. Builds or finds a harness, pins it, records a baseline and a noise floor, then runs rounds of 3-5 parallel experimenter subagents (one hypothesis each, own worktree), serial re-measurement by the orchestrator, a separate skeptic that strikes every claim the harness did not measure, and a living artifact that records what helped, what did not, and what is not worth the cost. Handles continuous metrics (time, bytes) and count metrics (failing tests, lint errors, target 0). Raises the target or stops on fixed rules. Does not ask permission between rounds. Never pushes, opens a PR, or posts. Not for goals with no harness: the skill stops at the gate and says so. Triggers -- "/iterate", "hill-climb this", "make X N times faster", "keep going until X is under Y", "get these failures to zero", "explore every idea to improve X".
argument-hint: "<goal with metric and target> [--stretch <target>] [--rounds <n> | --unbounded] | --present <ledger path>"
---

# Iterate

Move one measured number toward a target over many rounds. The harness decides what is true. Experimenters propose and implement. The orchestrator (you) measures. A skeptic audits. The ledger records every attempt.

Unlike `/loop` or `ralph-loop`, which repeat a prompt, this skill accepts only measured change. Advocacy is not part of the run. `--present` builds an audience-facing page afterwards, from accepted rows only.

## Step 0: Frame the goal

Fill these fields before anything else. Ask the user only for a field you cannot fill from the request, the code, or prior work.

- **Metric kind**:
  - **Continuous**: time, bytes, memory. Compared by median, noise is the spread of repeat runs.
  - **Count**: a set of failing items (test files, lint errors, type errors) with a target, often 0. The metric is the size of the set, but every decision uses the set itself (Step 1.6).
- **Metric**: the number, its unit, and its direction (`median ink render ms, lower is better`, `failing test files out of 1181, target 0`).
- **Workloads**: the inputs or configurations the harness runs, from small to worst case. Not one convenient case.
- **Target**: per workload, or one named aggregate. Continuous default: geometric mean of the per-workload ratios. `--stretch` sets a second target, which can be a different metric (for example, a speedup after the count reaches 0).
- **Acceptance rule**:
  - Continuous: smallest gain worth keeping (default 2% on the aggregate) and the per-workload regression limit (default 2%).
  - Count: a step is accepted when it fixes at least one item reliably and breaks none (Step 3.4).
- **Cost bar**: a continuous gain under 5% that adds a dependency, more than 200 changed lines, or a new cache with invalidation logic is `not worth it`. Override from the request.
- **Correctness oracle**: how the harness proves behavior did not change (pixel diff, snapshot, the normal test config, checksum). Name it per workload when the workloads change configuration.
- **Guardrails**: other numbers that must not get worse past a stated margin (memory, bundle size, type-check, lint). In a monorepo, type-check and lint run on every workspace that depends on a package the diff touches, not only the package itself. Get the dependents from the workspace graph (for example, `turbo run type-check --filter='...<pkg>'`).
- **Forbidden techniques**: constraints on how the fix is made ("no `vi` stubs", "no per-file resets", "no skipped tests"). Also list the **local escapes** that opt one item out of the target instead of fixing it: a per-file or per-test config override (`sequential`, `shuffle: false`, per-file isolation), `.skip` or `.todo`, a raised timeout, an exclude-list entry. Turn each into a mechanical check (a grep count, a lint rule, a diff scan) and run it as a guardrail with a limit of no increase.
- **Profiler or diagnosis**: what shows where the cost or failures come from. For continuous metrics, a profiler or a harness flag. For count metrics, a root-cause classification of the failing set (Step 3.1).
- **Prior work**: branches, PRs, docs, earlier experiments. Read them. By default, seed round 1 with their ideas and credit them. When the user says not to repeat prior work, use it only to rule ideas out. Never base the integration branch on a teammate's work-in-progress branch unless the user says so.
- **Budget**: `--rounds <n>` (default 6). `--unbounded` removes the round cap only. Only the user's words set `--unbounded`.

## Step 1: Set up and pass the harness gate

No idea work starts until this step passes.

1. **Orchestrator worktree.** Create a dedicated worktree on a new local branch `at/iterate-<slug>` from the base commit: `git worktree add <path> -b at/iterate-<slug> <base>`. All measurement and merging happens there. Never check out, merge, or measure in the user's own worktree.
2. **Bootstrap command.** Write one command that makes any worktree ready to run the harness: dependency install plus any dependency build the harness needs (for example, `bun install && bun run turbo run build --filter='<pkg>^...'`). Make the install deterministic and forced (for example, `bun install --frozen-lockfile --force`): a plain install can leave behind a dependency patch from an earlier checkout. Run it in the orchestrator worktree and record it in the run state. Every experimenter runs it first.
   Also record the **dependency inputs**: the lockfile, every `package.json`, patch directories, and settings such as `patchedDependencies`. Record a hash of them as installed in the run state.
3. **Machine.** Check `uptime` load. A new worktree and a dependency install trigger macOS Spotlight indexing (`mdworker_shared`), which can push load past 30. When `mdworker` is busy, ask the user once to add the worktree parent and the scratchpad root to System Settings > Spotlight > Privacy. Do not change the setting yourself. Other Claude sessions also load this machine. When no quiet window comes within 30 minutes, measure anyway, interleave as in Step 3.3, and record the load next to every number.
4. **Harness.** Find an existing benchmark or build one. One command runs the metric, the oracle, and every guardrail, and prints JSON lines. The default invocation, with no flags, runs all of them for every workload. Skipping the oracle takes an explicit flag (`--skip-oracle`), and the output of a skipped run carries `"oracle": "skipped"`. Use that flag only for diagnosis runs. The full-harness wrapper owns the timing lock: it writes its PID to `<scratchpad>/iterate-<slug>/timing.lock` before the first timed run, and removes the lock in an exit `trap`, so a crash or Ctrl-C cannot leave it behind. Never create or remove the lock by hand: a hand-made lock outlives its session and stalls every later experimenter. A lock with no PID, or whose PID is no longer running, is stale, and experimenters ignore it. The experimenter wait rule (Step 3.2) works only when this wrapper exists. The gate runs the harness with no flags, checks that each workload prints an oracle line, and checks that the lock exists during the run and is gone after it. A measurement without an oracle result is invalid and never feeds a verdict. The harness itself must pass the repo's type-check and lint, because those are often guardrails. Commit it on the integration branch.
5. **Tiers.** When one full run takes more than 5 minutes, also define a **proxy**: a fixed subset or a fixed seed that runs in under 2 minutes, with a fixed low worker count (2 by default) and a memory cap per worker. Experimenters use only the proxy, never the full harness: several full runs at once push workers out of memory and make every number useless. Acceptance and every stack step use the full harness.
6. **Pin.** A file is pinned when an edit to it can change a recorded number or an oracle result: the harness, the workload inputs, the oracle, the test configs they load, and the wrapper script you call to measure. A file is **tooling** when it cannot: artifact rendering, ledger helpers, cleanup scripts. List both groups in the run state, so nobody mistakes one for the other. Record a `sha256` of each pinned file. Before every measurement, check the hashes. Reject any experimenter diff that touches a pinned file. When you change a pinned file yourself, record the new hash and re-baseline before the next verdict.
7. **Baseline and noise floor.** Pick the repeat count `N` from the run cost: 10 for runs under a minute, at least 5 for continuous metrics, at least 3 for count metrics.
   - Continuous: run the baseline `N` times. The floor is the interquartile range (IQR) per workload. A delta smaller than 2x the floor is noise.
   - Count: run the baseline `N` times and keep each run's failing set. Items that fail in every run are the **stable set**. Items that fail in some runs and pass in others are the **flaky set**. The churn is the largest symmetric difference between two runs of the same commit. When the harness has a seed (shuffle order, scheduling), vary it across runs. For count metrics, decisions use the per-item sets, never a count delta against a floor: with heavy churn the count swings by dozens of items while the real fixes sit inside the swing. Record the churn only to judge harness health and to size `N`.
8. **Oracle flakes.** Rerun each oracle failure alone, twice. A failure that passes both times alone is an oracle flake. Record it, and exclude it from verdicts unless it also fails alone later.
9. **Gate.** The oracle passes on the baseline, apart from recorded flakes. Continuous: the floor is smaller than half the smallest gain worth keeping. Count: the stable set is not empty, or the flaky set is the target. When the harness cannot get stable, stop and tell the user what made it unstable. Do not continue on estimates.

## Step 2: Ledger and artifact

The ledger is a markdown file in the scratchpad: `iterate-<slug>/ledger.md`. Write each sub-step's result to it before you start the next sub-step. After compaction, read it first.

It starts with a **Run state** block, rewritten at every sub-step:

- the Step 0 fields;
- the harness, proxy, and bootstrap commands, and the pinned-file hashes;
- the orchestrator worktree path, the integration branch, and its current SHA;
- the current best numbers, the noise floor in use, and for count metrics the current stable and flaky sets (or a path to them);
- the round number and the sub-step in progress (fan-out, re-measure, skeptic, stack);
- the **measurement queue**: each candidate with the sessions it still needs (Step 3.3);
- open experimenter branches, worktree paths, and speculative bases;
- whether the altitude change (Step 4) is spent;
- the artifact URL.

Below it, one row per idea: round, idea, source (prior work, agent, consult), branch and SHA, base (integration SHA or speculative base), result per workload (continuous: median and IQR delta; count: fixed items and broken items), oracle, guardrails, cost, skeptic verdict, status (`kept`, `dropped`, `not worth it`, `unmeasured`) and the reason.

A **Production bugs found** section lists real product defects the run uncovered (often hidden by a mock or a stub): the bug, the evidence, the file, and whether the integration branch fixes it. Experimenters report them in their return. These bugs outlive the run, so they must not stay buried in a test-infra branch.

The artifact is a page rendered from the ledger: goal, baseline, current best, best-so-far per round, the full table, production bugs found, tradeoffs and guardrail movement, and open ideas not yet tried. Load `artifact-design` before the first publish. Republish after every round without asking. Tell the user the link once, then report each round in one line.

## Step 3: Rounds

1. **Diagnose and pick.** Continuous: profile the current best. Count: classify the stable and flaky sets by root cause. A round of 3-5 read-only diagnosis agents is a valid round 1, and it often beats guessing. Pick 3-5 hypotheses. Each is one change with a predicted effect and the items or workloads it should move.
   - **Partition by seam, not by symptom.** Group hypotheses by the production boundary each one changes (a module, an injected dependency, a shared state owner), not by failure message or hot spot. Two symptom clusters often need the same seam, and two experimenters then build that seam two different ways. When two hypotheses need one seam, give it one owner: run that hypothesis first, or name the owner and the seam's shape in every prompt that touches it.
   - **Foundation changes go alone.** A change that touches a large share of the files other hypotheses edit (a codemod, a global config change, a shared helper rewrite) runs alone in its own round. It stacks first, and the next round forks from it. Otherwise every parallel change conflicts with it at stack time. Commit a codemod as a script with its output. When it must share a round, merge it last by rerunning the script on the new base instead of merging its diff.
2. **Fan out.** First pass the fan-out gate. Each experimenter worktree is a full checkout plus installed dependencies, so worktrees left behind fill the disk within a few rounds:
   - `git worktree list` shows no experimenter worktree from an earlier round whose row is settled. When one remains, run Step 3.6 now.
   - Free disk (`df -k` on the worktree volume) is at least 2x the orchestrator worktree's size (`du -sk`, measured at the gate) times the fan-out count. When it is not, stop the run and tell the user the free space, the space needed, and the worktrees that hold it.
   Then start one `Agent` per hypothesis with `isolation: "worktree"`. That worktree starts from this session's own HEAD, not from the integration branch, so the prompt must fix it. Tell each experimenter:
   - first run `git checkout -B at/iterate-<slug>-r<round>-<n> <base SHA>`, then check that `git rev-parse HEAD` prints `<base SHA>`, and stop if it does not;
   - run the bootstrap command;
   - work, test, and run every command only in its own worktree, and check `pwd` before each test run (never the orchestrator worktree or the user's worktree);
   - write scratch files and temp configs only in `<scratchpad>/iterate-<slug>/<branch>/`;
   - implement only its one change, and do not touch the pinned files;
   - use no forbidden technique and no local escape, listed by name in the prompt, and report an item it cannot fix without one as unfixed;
   - run the proxy at least twice before and twice after the change, and wait while `<scratchpad>/iterate-<slug>/timing.lock` exists and its PID is running, then commit. When the lock is older than one full measurement pass, report it in the return instead of waiting silently;
   - type-check every dependent workspace of any shared package it touched;
   - keep exact production behavior on every path the harness cannot see. An injected default must match what it replaces, including receiver binding (`(...args) => fetch(...args)`, never a bare `fetch` reference), timing, error paths, and cleanup. Reuse the original implementation instead of rewriting it (keep the library, wrap it). List each such path in the return;
   - return the branch name, the SHA, a diff summary, its raw output, any production bug it found, and the paths of any temp files and processes it left behind;
   - never push, and never claim a number it did not print.
   Its numbers are advisory. Parallel agents contend for the machine.
   - **Speculative bases.** While a candidate waits for re-measure, you may fork new hypotheses from its SHA to keep agents busy. Record the speculative base on each row. When the base is rejected, re-measure each dependent as a merge onto the real integration branch, or drop it.
3. **Re-measure, one at a time.** Nothing else runs during a timing session. The harness wrapper holds `timing.lock` for the whole session (Step 1.4), so experimenters hold their proxy runs. Never time with a bare command that skips the wrapper. For each candidate that claims a gain:
   - Build a measurement commit in the orchestrator worktree: the current integration SHA with the candidate merged in. This works even when the pinned harness changed after the candidate forked.
   - After every checkout, hash the dependency inputs. When the hash differs from the installed hash in the run state, run the bootstrap command and record the new installed hash. This applies in both directions: a candidate that changes dependencies needs its install, and the next checkout needs the original back. A dependency-changing candidate then pays one install per alternation, so interleave it in fewer, longer blocks.
   - Check the pinned hashes. Run the full harness with no flags, which includes the oracle and the guardrails. Before you record a result, check that the output has an oracle line for every workload, and none says `skipped`. When one is missing, rerun. Do not record the result.
   - Continuous: interleave best and candidate (best, candidate, best, candidate), `N` runs each. Delta is the candidate median minus the same-session best median.
   - Count: run best and candidate `N` times each, on the same seeds. **Fixed** items fail in every best run and pass in every candidate run, across all seeds and both sessions. **Broken** items pass in every best run and fail in every candidate run under at least two seeds. Flaky-set items that move are churn, not results. The gain is the fixed set minus the broken set. The count delta is a secondary check only: report it, and question a result where it points the other way.
   - **Cascades.** A cascade is a single candidate run whose count exceeds the same-seed best run by more than 2x the largest churn between two best runs. The per-item sets miss a cascade that appears under only one seed. One such order kills a worker or poisons a global, and that is a real defect, not churn. Rerun that seed twice on both best and candidate before any verdict. When the cascade repeats on the candidate and not on the best, the candidate caused it: reject the candidate, or diagnose and fix it as a new hypothesis. When the best cascades on that seed too, record the seed in the flaky notes and continue.
   - Repeat in a second session. A result counts only when both sessions show it. When a candidate joins the queue mid-session, schedule both of its sessions in the queue at the moment it joins.
   - Recompute the floor from this round's best runs.
   - **Diagnosis runs** load the machine too. Run them between timing sessions, or under `nice -n 19` with one worker when the next timing session is more than an hour away. Never during a timing session.
4. **Skeptic.** One fresh `Agent` gets this round's ledger rows, the diffs, and your raw re-measure output. It does not get your opinion of them, or the experimenters' numbers. Tell it to strike claims, not improve them, to edit nothing, and to claim no run it did not perform. It rejects:
   - continuous: a delta inside 2x the noise floor, or one that did not repeat in both sessions;
   - count: a step with no fixed items, or with any broken item, or whose "fixed" items are all in the flaky set, or with a cascade run that has no seed rerun recorded (Step 3.3);
   - a result claimed for workloads it was not measured on;
   - any workload worse than the regression limit;
   - an oracle failure (apart from recorded flakes) or a guardrail breach;
   - any use of a forbidden technique or local escape, including one the mechanical check misses (grep the diff for each listed escape);
   - any number no raw output shows;
   - a gain that depends on the benchmark, not the product (a warm cache the real app lacks, skipped work the real app does);
   - a diff that touches a pinned file;
   - a new default implementation or hand-written replacement that differs from the code it replaced on a path the harness cannot see. Tests inject fakes and Node is lenient, so only a side-by-side read of old and new catches these. Check receiver binding, timing, error paths, and cleanup (for example, a debounce rewrite that drops a `clearTimeout`).
   Apply the cost bar yourself to rows the skeptic accepts, and record the reason for each `not worth it`.
5. **Stack.** Merge accepted changes into the integration branch one at a time, largest gain first. After each merge, run the metric and the guardrails. Revert the merge when a check fails, when it breaks an item, or when the combined result is not better than before the merge (continuous: by 2x the floor, count: the merge adds no fixed item). Before the round's stack is accepted, the oracle must pass on the final tip. When the tip fails the oracle, or the run stops at a middle step, run the oracle on each step to find the one that broke it, and revert that step. On a merge conflict, skip the change and re-queue the hypothesis for the next round on the new best.
6. **Clean up.** Subagents cannot delete files or kill processes, so this step is yours. The fan-out gate (Step 3.2) checks that it ran. After each round:
   - stop stray processes whose working directory is under an experimenter worktree (find them with `pgrep -fl` on the worktree path);
   - delete scratch files with `~/.claude/scripts/claude_rm_scratch.py`;
   - remove each settled experimenter worktree with `git worktree remove --force` (installed dependencies are untracked, so a plain remove refuses), then `git worktree prune`, and keep the branches;
   - list anything you could not remove in the round report, with absolute paths, for the user.

## Step 4: Raise or stop

After each round, check in this order:

1. **Target reached.** With `--stretch`, move to the stretch target. When it is a new metric, run Step 0 and Step 1 again for it, then continue. Without `--stretch`, stop.
2. **No progress.** A round makes progress when the stacked result passes the acceptance rule. After two rounds in a row without progress, change altitude. This happens once per run. Run `/expert-consult` or the `first-principles` agent with the ledger as input. Ask whether the metric, the workload, or the architecture is the real limit. Run one more round on what comes back. Two more rounds without progress stop the run, `--unbounded` included.
3. **Budget spent.** Stop at the round cap unless the user said `--unbounded`.

## Step 5: Final report

Republish the artifact with final numbers. In chat, tell the user the baseline, the final number per workload, the target, the integration branch, the ledger path, and each production bug found. Do not file tickets for the bugs. The user decides. The branch is local. Do not push it.

## `--present <ledger path>`

Run only when the user asks. It builds a page for an audience: a before-and-after demo the reader can feel, and the case for merging. It reads the ledger, uses only `kept` rows, and keeps every tradeoff and guardrail movement from the final report. It does not argue a tradeoff away. A tradeoff the user accepts is the user's call, stated as such.

## Rules

- The harness decides. A claim with no harness output behind it does not go in the report.
- Never push, open a PR, comment, or post.
- Never measure, merge, or check out in the user's own worktree.
- Keep the fan-out at 3-5 agents per round. Time candidates one at a time.
- Between rounds, do not ask permission. Report one line per round and keep going.
- When the user corrects a Step 0 field mid-run, update the run state first. Re-measure the current best when the change affects measurement.
