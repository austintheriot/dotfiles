---
name: iterate
description: Long, unattended hill-climb on one measured number. Builds or finds a harness, pins it, records a baseline and a noise floor, then runs rounds of 3-5 parallel experimenter subagents (one hypothesis each, own worktree), serial re-measurement by the orchestrator, a separate skeptic that strikes every claim the harness did not measure, and a living artifact that records what helped, what did not, and what is not worth the cost. Raises the target or stops on fixed rules. Does not ask permission between rounds. Never pushes, opens a PR, or posts. Use when the goal is a number that moves (render time, CI minutes, bundle size, memory, error rate). Not for goals with no harness: the skill stops at the gate and says so. Triggers -- "/iterate", "hill-climb this", "make X N times faster", "keep going until X is under Y", "explore every idea to improve X".
argument-hint: "<goal with metric and target> [--stretch <target>] [--rounds <n> | --unbounded] | --present <ledger path>"
---

# Iterate

Move one measured number toward a target over many rounds. The harness decides what is true. Experimenters propose and implement. The orchestrator (you) measures. A skeptic audits. The ledger records every attempt.

Unlike `/loop` or `ralph-loop`, which repeat a prompt, this skill accepts only measured change. Advocacy is not part of the run. `--present` builds an audience-facing page afterwards, from accepted rows only.

## Step 0: Frame the goal

Fill these fields before anything else. Ask the user only for a field you cannot fill from the request, the code, or prior work.

- **Metric**: the number, its unit, and its direction (`median ink render ms, lower is better`).
- **Workloads**: the inputs the harness runs, from small to worst case. Not one convenient case.
- **Target**: per workload, or one named aggregate (geometric mean of the per-workload ratios is the default). `--stretch` sets a second target.
- **Per-workload regression limit**: how much any single workload may get worse when another gets better. Default 2%.
- **Smallest gain worth keeping**: default 2% on the aggregate.
- **Cost bar**: a gain under 5% that adds a dependency, more than 200 changed lines, or a new cache with invalidation logic is `not worth it`. Override from the request.
- **Correctness oracle**: how the harness proves output did not change (pixel diff, snapshot, test suite, checksum). A speedup that changes output is a regression.
- **Guardrails**: other numbers that must not get worse past a stated margin (memory, bundle size, cold start).
- **Profiler**: the tool that shows where time or bytes go for this stack, or a harness flag that emits a profile.
- **Prior work**: branches, PRs, docs, earlier experiments. Read them. Seed round 1 with their ideas, and credit them in the ledger.
- **Budget**: `--rounds <n>` (default 6). `--unbounded` removes the round cap only. Only the user's words set `--unbounded`.

## Step 1: Set up and pass the harness gate

No idea work starts until this step passes.

1. **Orchestrator worktree.** Create a dedicated worktree on a new local branch `at/iterate-<slug>` from the base commit: `git worktree add <path> -b at/iterate-<slug> <base>`. All measurement and merging happens there. Never check out, merge, or measure in the user's own worktree. It can hold unrelated uncommitted work.
2. **Harness.** Find an existing benchmark or build one. It is one command that prints JSON lines: workload, metric value, and an oracle result. Commit it on the integration branch.
3. **Pin.** List every harness, workload, and oracle file. Record a `sha256` of each in the run state. Before every measurement, check the hashes. Reject any experimenter diff that touches a pinned file.
4. **Baseline.** Check `uptime` load and other heavy processes (other Claude sessions run builds on this machine). Wait for a quiet machine or record the load next to the numbers. Run the baseline at least 10 times. Record the median and the interquartile range (IQR) per workload.
5. **Noise floor.** The IQR per workload. A delta smaller than 2x the floor is noise.
6. **Gate.** The oracle passes on the baseline. The noise floor is smaller than half the smallest gain worth keeping. When the floor is too large, fix the harness (more iterations, warmup, pinned inputs). When it cannot get stable, stop and tell the user what made it unstable. Do not continue on estimates.

## Step 2: Ledger and artifact

The ledger is a markdown file in the scratchpad: `iterate-<slug>-ledger.md`. Write each sub-step's result to it before you start the next sub-step. After compaction, read it first.

It starts with a **Run state** block, rewritten at every sub-step:

- the Step 0 fields;
- the harness command and the pinned-file hashes;
- the orchestrator worktree path, the integration branch, and its current SHA;
- the current best numbers and the noise floor in use;
- the round number and the sub-step in progress (fan-out, re-measure, skeptic, stack);
- open experimenter branches and worktree paths;
- whether the altitude change (Step 4) is spent;
- the artifact URL.

Below it, one row per idea: round, idea, source (prior work, agent, consult), branch and SHA, delta per workload (median and IQR), oracle, guardrails, cost, skeptic verdict, status (`kept`, `dropped`, `not worth it`, `unmeasured`) and the reason.

The artifact is a page rendered from the ledger: goal, baseline, current best, best-so-far per round, the full table, tradeoffs and guardrail movement, and open ideas not yet tried. Load `artifact-design` before the first publish. Republish after every round without asking. Tell the user the link once, then report each round in one line.

## Step 3: Rounds

1. **Profile and pick.** Profile the current best. Pick 3-5 hypotheses. Round 1 also draws on prior work. Each hypothesis is one change with a predicted effect and the workloads it should move.
2. **Fan out.** One `Agent` per hypothesis with `isolation: "worktree"`. Tell each experimenter:
   - first run `git checkout -B at/iterate-<slug>-r<round>-<n> <integration SHA>`;
   - implement only its one change, and do not touch the pinned files;
   - run the oracle and the harness for its own guidance, then commit;
   - return the branch name, the SHA, a diff summary, and its raw output;
   - never push, and never claim a number it did not print.
   Its numbers are advisory. Parallel agents contend for the machine.
3. **Re-measure, one at a time.** Nothing else runs during timing. In the orchestrator worktree, for each candidate that claims a gain: check the pinned hashes, check out its SHA, and run the harness interleaved with the current best (best, candidate, best, candidate), at least 10 runs each. Delta is the candidate median minus the same-session best median. Rerun the oracle and every guardrail yourself. Then repeat the whole measurement once more. A gain counts only when both measurements show it beyond 2x the noise floor. Recompute the floor from this round's best runs.
4. **Skeptic.** One fresh `Agent` gets this round's ledger rows, the diffs, and your raw re-measure output. It does not get your opinion of them, or the experimenters' numbers. Tell it to strike claims, not improve them, to edit nothing, and to claim no run it did not perform. It rejects:
   - a delta inside 2x the noise floor, or one that did not repeat;
   - a delta claimed for workloads it was not measured on;
   - any workload worse than the regression limit;
   - an oracle failure or guardrail breach;
   - any number no raw output shows;
   - a gain that depends on the benchmark, not the product (a warm cache the real app lacks, skipped work the real app does);
   - a diff that touches a pinned file.
   Apply the cost bar yourself to rows the skeptic accepts, and record the reason for each `not worth it`.
5. **Stack.** Merge accepted changes into the integration branch one at a time, largest gain first. After each merge, rerun the harness, the oracle, and the guardrails. Revert the merge when a check fails or the combined result is not better than before the merge by 2x the floor. On a merge conflict, skip the change and re-queue the hypothesis for the next round on the new best.
6. **Clean up.** Remove each experimenter worktree once its row is settled (`git worktree remove`). Keep the branches.

## Step 4: Raise or stop

After each round, check in this order:

1. **Target reached.** With `--stretch`, move to the stretch target and continue. Without it, stop.
2. **No progress.** A round makes progress when the stacked gain is at least the smallest gain worth keeping. After two rounds in a row without progress, change altitude. This happens once per run. Run `/expert-consult` or the `first-principles` agent with the ledger as input. Ask whether the metric, the workload, or the architecture is the real limit. Run one more round on what comes back. Two more rounds without progress stop the run, `--unbounded` included.
3. **Budget spent.** Stop at the round cap unless the user said `--unbounded`.

## Step 5: Final report

Republish the artifact with final numbers. In chat, tell the user the baseline, the final number per workload, the target, the integration branch, and the ledger path. The branch is local. Do not push it.

## `--present <ledger path>`

Run only when the user asks. It builds a page for an audience: a before-and-after demo the reader can feel, and the case for merging. It reads the ledger, uses only `kept` rows, and keeps every tradeoff and guardrail movement from the final report. It does not argue a tradeoff away. A tradeoff the user accepts is the user's call, stated as such.

## Rules

- The harness decides. A claim with no harness output behind it does not go in the report.
- Never push, open a PR, comment, or post.
- Never measure, merge, or check out in the user's own worktree.
- Keep the fan-out at 3-5 agents per round. Time candidates one at a time.
- Between rounds, do not ask permission. Report one line per round and keep going.
- When the user corrects a Step 0 field mid-run, update the run state first. Re-measure the current best when the change affects measurement.
