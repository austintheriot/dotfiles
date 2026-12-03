---
name: expert-review-pr
description: Use when reviewing someone else's pull request and drafting the result as a pending GitHub review as an outside reviewer. Runs the expert panel over the PR diff plus a second independent pass over the tests (untested paths, uncovered edge cases, surviving mutants) and, when the change adds files, modules, or public names, a pass checking that they match the project's existing structure and naming, holds both to the same bar of a named defect with a concrete trigger and a real consequence, summarizes locally, and on approval creates one pending review with inline comments through draft-review. The user submits the review. Not for reviewing your own work -- use /expert-review for that.
---

# Expert Review PR

Review another person's pull request and draft the result as a pending review on GitHub.

Analysis comes from the `/expert-review` panel. Everything after analysis is different: a far harsher filter, a drafted artifact that others will read, and a voice that is openly Claude's rather than the user's.

**Read `~/.claude/rules/outside-pr-review.md` first.** It holds the posture that every outside-review skill shares: the two overriding rules, scope resolution, the signed-in user, voice, the internals rule, the contribution contract, the local summary, uploads, and the standalone ending through `draft-review`. The two rules: create the review only on an answered approval, and never submit it. This file adds what is specific to a code review: the analysis, the filter, the body shape, and the inline comment shapes.

For the self-authorship line, name `/expert-review`:

> This pull request is authored by you. `/expert-review` is the skill built for your own work. Continuing.

## Orchestrated mode

When the invocation includes `--contribution <path>`, follow the orchestrated mode in `~/.claude/rules/outside-pr-review.md`. Run the analysis and the filter as usual. Then write one `code-review` contribution as JSON to that path. Skip the local summary, the approval question, and `draft-review`. Each inline comment names the id of its finding, so this skill assigns a finding id to every finding. Fill `behavior` on every code finding that has a user-visible symptom, because only those findings go to the other outside-review skill for verification. The posture file holds the field contract. Put the agent-and-model line, the finding count line, and the harmful-convention line in `handback`, as the Local summary section says. A clean run writes empty `comments` and empty `findings`, with the clean body (see Clean runs).

## Trace mode

Trace mode answers one question for each finding it receives: which code causes this behavior? The findings come from any source, such as a failed step or an observed bug. The posture file `~/.claude/rules/outside-pr-review.md` defines the `code-trace` kind, its `verdicts` table, and every field type. Follow it.

**Input.** `--trace <findings.json> --contribution <path>`. Optional: `--known <findings.json>`. Each file is a JSON object `{"findings": [...]}`. Each entry has the finding shape from the posture file. The `--known` file can also be a full `code-review` contribution. Trace mode reads its `findings` array and ignores the other keys. The user is not reachable. Put every blocker into `handback`.

**Run these steps, in this order:**

1. Scope. Resolve the pull request and its head, and write the full head SHA to `head`.
2. Fetch the change set with the `pr-diff` agent.
3. For each finding in input order, derive the behavior. Use the finding's `behavior`. When it has none, use its `title` and `body`. Never invent a behavior the finding does not state.
4. Find the code in the diff, or the code that the diff calls, that causes the behavior. Read the code. Do not guess from the behavior alone.
5. Hold each candidate cause to the filter in this skill: a named defect, a concrete trigger, and a real consequence. Apply the verify step to every `root-cause` candidate. A candidate that fails the filter is `inconclusive`. `root-cause` means the cause is in code and clears the bar: a named defect, a concrete trigger, and a real consequence.
6. Dispatch only the panel agents whose lens fits the behavior. Do not run the full panel. When the behavior is about structure, naming, or tests, run the matching pass. Otherwise skip both passes.
7. Write the verdicts.

**Results.**

| Result | Means | Fields |
|---|---|---|
| `root-cause` | A line in the diff, or code that the diff calls, causes the behavior, and the cause clears the filter. | `body` in the inline comment shape of this skill. `anchor` on a changed line when one reaches the cause. |
| `no-code-cause` | The behavior comes from configuration, data, the environment, or is expected. | `body` names the source. No `anchor`. |
| `inconclusive` | The run did not find a cause and cannot rule one out. | `body` says what the run read and what stayed open. No `anchor`. |

**Anchor.** A `root-cause` anchor sits on a changed line, with `side` `RIGHT`. Verify it against the patch. When the cause sits in unchanged code, anchor on the nearest changed line that calls it, and name the real location in `body`. When no changed line reaches the cause, write `root-cause` with no `anchor` and name the location in `body`. If the cause is outside the code, write `no-code-cause`. If the run found no cause, or a candidate fails the filter, write `inconclusive`.

**Duplicates.** When `--known` is present, compare each finding with the known findings. When a known finding covers the same defect, set `duplicateOf` to its `id`. Use it with `root-cause` or `no-code-cause`. The `body` still explains the cause, so the orchestrator can merge.

**Coverage.** Write exactly one verdict for each input finding, in input order, with the finding's `id` in `id`. When the run does not get to a finding, write `inconclusive` and say so in `body`.

**Blockers.** A blocker can stop every finding. Examples: the pull request or head cannot be resolved, or the diff fetch fails. Then write `inconclusive` for every finding, with the blocker in `body`. Add one `handback` line for the blocker.

**Unreadable input.** When the `--trace` file cannot be read, is invalid JSON, or lacks a `findings` array, that is a blocker. Write `verdicts` as an empty array and add one `handback` line that names the file and the parse error. An empty `findings` array is not a blocker. It gives empty `verdicts`, and that is legal. When the `--known` file cannot be read or parsed, trace anyway, set no `duplicateOf`, and add one `handback` line that names the file and the parse error.

**Contribution.** Write one file at `--contribution <path>` as `kind: "code-trace"`, with `version`, `kind`, `pr`, `head`, `verdicts`, `uploads`, and `handback` only. It has no `body`, `comments`, or `findings`. A verdict has `id`, `result`, `body`, and optional `anchor` and `duplicateOf`. Put every local path that a verdict cites in `uploads`, in citation order. Put these items in `handback`:

- Each blocker.
- A `--known` parse failure.
- Each finding left `inconclusive` because the run hit a time or read limit.

Write the file in one call, as the last action of the run. Never post, upload, or ask to post.

## Analysis

Follow `/expert-review`'s process for Stage 1 through Stage 6: fetch the change set with the `pr-diff` agent, discover project conventions, classify regions, dispatch specialists in parallel, synthesize with the skepticism discipline.

Read `~/.claude/skills/expert-review/SKILL.md` for those stages rather than reimplementing them. Two amendments to the dispatch prompt:

- Mode is always `diff`.
- Add to each dispatch prompt: *"Findings will be posted publicly to the author of this change. Two kinds of finding survive synthesis. A defect names a concrete trigger and a concrete consequence. A design finding names the mechanism the change uses (file:line), an alternative anchored in this repository (a file:line precedent, or a quoted rule from a repository doc or lint config), and a cost that already exists in this diff: for example a second source of truth, state owned at the wrong lifetime, a consumer that reaches into its producer, or a test that mocks IO only to reach a decision. Report your full range as the panel contract defines it, including `insight`; the synthesis stage filters."*
- For `data-flow`, `fp-effects`, `oo-architecture`, `code-simplifier`, and `first-principles`, also add: *"Read each file the diff touches in full, and the direct callers of each changed function, before you judge the design. A design problem shows in how data moves across files, not in one hunk. Search the repository for code that does the same job, and read the repository's rule files and architecture docs."*
- Dispatch `fp-effects` whenever the diff adds a function that both performs IO (network, storage, store reads, the clock, timers) and makes a decision from the result. Dispatch `data-flow` by the rules in `/expert-review`.

Do not tell the subagents to self-filter for severity. They obey that literally and drop real bugs. The filter below is applied once, at synthesis, where the whole set is visible.

## Model selection

Every agent call uses the cheapest model that can do that call's job. Choose it per call, from the size and risk of the region the call reviews. The choice is between Haiku, Sonnet, and Opus. Pass `model` explicitly on every Agent call. Do not rely on the agent definition's frontmatter or on inheritance from the main session, because both resolve to the session model.

**Start from Haiku. Move a call to Sonnet when any of these is true:**

- **The lens finds defects by reasoning about behavior.** `bug-hunter`, `security`, `concurrency`, `distsys-data`, `distsys-runtime`, `data-flow`, `rust-unsafe`, `rust-async`, `typescript-types`, `fp-types`, `sync-and-offline`, `platform-payments`, and any lens whose region touches money, auth, persistence, or concurrency. A missed defect here costs the most, and the main session cannot recover a finding that the agent never reported.
- **The call runs experiments and explains them.** The test pass runs the suite and mutation testing, then must say what each surviving mutant lets through.
- **The region is large or spread out.** More than roughly 300 changed lines for that agent, or changes across more than three top-level directories or modules.
- **The change is a bug fix or is mixed** (Stage 3 change type), and the lens finds defects by reasoning about behavior. Agents catch fewer bugs on both kinds of change (Yang et al., arXiv 2610.13668).
- **The call must weigh conventions against each other.** For the structure and naming pass: the change adds a new top-level directory, module, package, crate, or namespace, renames or moves across directories, or changes a name that crosses a serialization, storage, or protocol boundary.

**Keep these on Haiku:**

- `pr-diff`, and any other call that fetches, lists, or counts.
- Checklist-shaped lenses on a small region: `documentation`, `readability`, `accessibility`, `i18n`, `ci-pipeline`, `licensing-and-oss`, and similar, when the region is under the size threshold above.
- The structure and naming pass when the change only adds files beside existing siblings of the same kind, or adds local names inside existing modules. The job then is counting and comparing.

When unsure between Haiku and Sonnet, pick Sonnet for a lens in the first list and Haiku otherwise.

**Move a call to Opus when both of these are true:**

- The lens finds defects by reasoning about behavior (the first bullet of the Sonnet list), and its region touches money, auth, persistence, sync, or concurrency.
- The region is large or spread out, by the size threshold in the Sonnet list.

Risk alone stays on Sonnet. Size alone stays on Sonnet. Agents that a skill or the repository dispatches with their own model setting, such as a verification agent the repository defines, keep that setting.

**Rerun once on Sonnet** when a Haiku call returns output without file and line references, contradicts the code on a fresh read, or obviously did not read the region (for example, it describes functions the diff does not contain). Do not rerun to get more findings from a call that returned a clean result with evidence.

Synthesis, the filter, verification of survivors against the code, and posting stay in the main session. Those steps decide what goes public, so they do not move to a smaller model.

A user instruction outranks this rule. "Use Opus for the panel" or `--model opus` applies to every specialist call for that run. A model named for one agent applies to that agent only.

Add one line to `handback` that starts with `Models:` and lists each agent with the model it ran on, and any rerun. That line is how the user tunes this rule. A standalone run shows it in the local summary. No mode posts it.

## The structure and naming pass

Dispatch `project-structure` and `naming-conventions` only when the change gives them something to judge. Decide each one separately from the change set, before the Stage 5 dispatch. When one fires, run it in parallel with the Stage 5 dispatch, as its own agent call separate from the panel. This decision replaces Stage 3 classification for these two lenses.

**`project-structure` fires when the change does any of these:**

- Adds, moves, renames, or deletes a file or directory. `git diff --name-status <base>...<head>` shows `A`, `R`, or `D`.
- Adds a module, package, crate, namespace, workspace member, Gradle subproject, Swift target, or feature folder.
- Adds an import that crosses a top-level directory, feature, or package boundary that did not cross before.
- Adds or edits a barrel or `index` re-export, a path alias, project references, or boundary lint config.
- Places a test, fixture, mock, story, or generated file.

**`naming-conventions` fires when the change does any of these:**

- Adds an exported or public name: a function, type, class, module, namespace, constant, or component.
- Adds or renames a field in a serialized type, schema, migration, `.proto`, GraphQL schema, or OpenAPI document.
- Adds or renames an environment variable, CLI flag, config key, HTTP header, route, metric, or event name.
- Renames anything, including a case-only rename.
- Adds a file whose name a tool reads (test files, stories, Go platform suffixes, framework-routed files).

**Neither fires** when the change only edits bodies of existing functions and adds names visible only inside one function, or is documentation-only, lockfile-only, or generated output. Say in the local summary which of the two ran, and why, in one line.

The pass asks one question: **does this change fit the project as it already is?** The reference is the repository's existing structure and naming, not the agents' canon. A project that organizes by type, uses `userID`, and puts tests in a mirrored `test/` tree sets the standard for this pull request. A change that matches the project and departs from an ecosystem guide is correct for this review.

Give each agent this scope, in addition to the standard dispatch template:

> Before you judge anything in the diff, establish the project's existing conventions from the code on the base branch. Read any documented convention (`CLAUDE.md`, `CONTRIBUTING.md`, `ARCHITECTURE.md`, style guides, lint config). Then measure the undocumented ones by counting. For each convention the diff touches, report the count: "31 of 33 feature folders hold a single `*Slice.ts`", "`git grep -w userID` returns 212 hits and `userId` returns 4". The existing project is the standard. An ecosystem canon applies only where the project has no measurable convention.
>
> Then check every new or moved file, directory, module, import edge, and name in the diff against those conventions. For each departure, report the convention with its count, the departure with its location, and what the departure costs: a search that misses half the uses, a tool that does not discover the file, a second word for one concept, a boundary the project enforces elsewhere, a future change that must now touch two places.
>
> Report three classes separately. First, departures from an established project convention. Second, defects at a boundary (a name that changes spelling across serialization, storage, or a tool, or a file a tool reads under the wrong name), whether or not the project is consistent. Third, places where the project's existing convention is itself harmful. Report the third class only, never as a reason to depart from the convention in this change.
>
> Findings will be posted publicly to the author of this change. Report your full range; the synthesis stage filters.

The pass and the panel can flag the same line. `readability` judges whether one name is clear. This pass judges whether the name matches the project. Keep both if both clear the filter, and merge them into one comment when they anchor to the same line.

## The test pass

Every run makes a second, independent pass over the tests. It is not optional, and it does not depend on whether `test-coverage` was matched to a region in Stage 3.

Run it in parallel with the Stage 5 dispatch, as its own `test-coverage` agent call. Independent means the test pass reasons about the change from scratch rather than reading the other lenses' output: it asks what this change can get wrong, then asks whether any test fails when it does.

Give it this scope, in addition to the standard dispatch template:

> Review this change for what the tests do not catch. For each in-scope behavior: the branches and error paths no test exercises, the boundary and edge-case inputs no test supplies, the states and orderings no test reaches, and the assertions that pass whether or not the behavior is correct. Also audit the tests the change adds or edits: a test that cannot fail, asserts on a mock instead of the behavior, or re-asserts the implementation is a gap wearing a test's name.
>
> Ground findings in execution rather than reading where you can. Run the suite. Run coverage tooling if the repository configures it. Mutate the source -- invert a condition, drop a guard, change a boundary, delete a line -- re-run the affected tests, and report the mutants that survive. A surviving mutant is evidence a real defect could ship; name the mutation and the tests that stayed green. For each survivor, also name the user-facing guarantee it leaves unprotected, and one plausible edit (a refactor, a feature reusing the path, a cleanup of a line that looks redundant) that would make the same change for an ordinary reason. Run mutants against every test file that imports the mutated module, not only the files the change touches.
>
> Findings will be posted publicly to the author of this change. Report your full range; the synthesis stage filters.

Mutation is a local experiment, not an edit to the change. Every mutation is reverted before the pass reports, and the working tree is left as it was found. Confirm that with `git status --porcelain` before the local summary; if the tree is dirty from the pass, restore it before going further.

The test pass and the code passes can flag the same region. Keep both: one says the code has a defect, the other says nothing would catch it.

## The filter

Apply this after synthesis, to the merged finding list.

**A finding is posted when it has all three of these:**

1. **A defect.** Something behaves other than intended, not something written other than you would write it.
2. **A trigger.** The input, state, sequence, or timing that produces the defect, specific enough that the author could reproduce it.
3. **A consequence.** What a user, an operator, or a downstream system experiences when the trigger fires.

Write all three out for each candidate before deciding. A finding you cannot state in that form does not go in the review. Design findings are the exception: they meet these three through their own bar (see design finding below), and are written out against that bar instead.

**Everything else is dropped.** Dropped means absent from the posted artifact: not inline, not in the body, not a question (unless it meets the Questions rule), not a forward-looking note, not an aside, not a parenthetical. A finding removed from the inline set and then mentioned in the body has not been dropped. This is the most common way the filter fails.

**A coverage finding meets those three through the bug it would let through.** A missing test is not itself a defect, so a finding that stops at "this path is untested" is dropped, whatever its confidence. To survive, it must name the specific wrong behavior that reaches production because no test fails: the defect is that behavior, the trigger is the input or state that produces it, the consequence is what the user or operator gets. "The retry path has no test" is dropped. "Nothing fails when the retry path double-charges, because the only test asserts the mock was called" is posted. A surviving mutant, named with the mutation and the tests that stayed green, is the strongest form of this evidence.

**A coverage finding must also name a likely edit that would cause the regression, or it is dropped.** A surviving mutant proves that a test is missing. It does not prove that anyone will ever make that change. The author's question is "why should I care that you could break it this way?" Answer it with an edit someone could plausibly make for an ordinary reason:
- A refactor that moves or merges the code, for example folding this helper into its caller.
- A new feature that reuses the path, for example adding a tab, a route, or a file type.
- A cleanup that deletes a line that looks redundant, for example a reset that seems to run twice, or a guard whose reason is not visible at the call site.
- A dependency or design-system change that alters a default the code relies on.

Coverage findings are not the maintenance hazards the verify step drops: the behavior is correct today and unpinned, and the fix is a test, not a code change.

**A coverage gap with no likely edit is still posted, as a short inline comment.** General coverage has value even when no specific edit threatens it. A surviving mutant with no likely edit is posted as a coverage gap when all of these are true:
- **The behavior is relevant to the pull request.** New or changed code qualifies. Existing behavior also qualifies when the change depends on it, moves it, or reuses its path. A gap in unrelated code next to the change is not posted.
- **A user or a contract depends on the behavior.** Ask whether anyone outside the code would notice if this behavior broke. That includes what a user sees or loses, an analytics property, a stored or sent value, and a function other modules call. The test is where the effect lands, not whether the function is public. A private helper qualifies when its output reaches the user, such as the function that decides which cards land in the deck. A branch no user or caller can reach does not qualify, such as a guard that only narrows a string to a union type.
- **A feasible test is named,** under the same rule as other coverage findings.
- **The panel rated the gap `minor` or higher.** A `nit` is still dropped.

A coverage gap does not need a likely edit. When a gap also has a likely edit, it is a full coverage finding and gets the full comment shape described under Inline comments.

Keep coverage gaps from burying the real findings. When the gaps outnumber the other posted comments, keep the ones a user meets most directly and drop the rest.

Percentages and line-coverage numbers are not findings. Neither is a missing test for code that cannot fail, nor a request for tests in general.

**A coverage finding must also name the test that would catch it, or it is dropped.** Before posting, write out the specific test to add: which test file it goes in (or which existing test to extend), the setup or sequence it drives, and the assertion that fails when the behavior breaks. Prefer extending an existing test the file already has over a new one when the existing test already walks the path. When no test could realistically catch the behavior -- it needs a real OS, real hardware, real network timing, a microtask interleaving no harness can force deterministically, or a mock so deep the test would only re-assert the implementation -- drop the finding, whatever its severity or confidence. A gap that no feasible test closes is not actionable for the author.

**An alignment finding meets those three through the project's own convention.** The defect is the departure from a convention the project demonstrably follows. The trigger is the new file, directory, import, or name, at its location. The consequence is the concrete cost the agent named. An alignment finding is posted when it has all of these:

- **The convention is established.** A documented project rule, an enforced lint or boundary rule, or a measured count where the project follows the convention in nearly every case and the counts are stated. A count of 3 of 5 is not a convention. A count of 31 of 33 is.
- **The change departs from it** at a line in the diff.
- **The cost is concrete.** "Inconsistent" is not a cost. "A `git grep -w userID` now misses this field" is.

Alignment findings that meet those three take the severity floor described below. They still need the confidence floor and the verify step. Post the count in the comment. The count is evidence about the code, and it makes the finding something other than a preference.

A departure toward a better convention is still a departure. Post it as an alignment finding. Do not post it as an endorsement of the new pattern. A pull request that wants to change the project's convention has to change it everywhere, or say in its description that a migration is starting.

Findings in the third class (the existing convention is itself harmful) are never posted on someone else's pull request. They are not about this change. Show them in the local summary under a separate line so the user can raise them elsewhere.

Boundary defects from the pass need no convention count.

**A change-level finding meets those three through evidence about the change itself.** These answer the two questions human reviewers say AI review skips: "why was this needed?" (`first-principles`, necessity check) and "is there a better way to organize this now that the code has changed?" (`code-simplifier`, structure the change made obsolete). A change-level finding is posted only in one of these shapes:

- **The purpose is already served.** Existing code at file:line already does what the change adds. The cost is two implementations that drift.
- **The code does something other than its stated purpose.** The description or linked issue says one thing, and the lines in the diff do another, or carry an unrelated behavior change with no stated reason. Quote the claim and cite the lines.
- **The change left structure behind.** Logic now exists in two places that must change together, or the change made a branch, parameter, or abstraction dead or constant. Cite both sides with file:line, and name what the next change in this area pays.

A bare question ("why was this needed?", "could this be organized better?") is dropped. A reorganization the change does not depend on is dropped, unless it meets the design-finding bar below. A missing description with no other evidence is dropped: that is a process note, not a finding about the code.

**A design finding meets those three through the shape of the change.** It says that the change uses the wrong mechanism: data moves through the wrong layer, IO is mixed into logic that a pure function could hold, state has the wrong owner or lifetime, or a dependency points the wrong way. The code can work today. The defect is the mechanism, and the cost must already exist in this pull request. A design finding is posted only when it names all three of these:

1. **The mechanism the change uses,** cited at file:line in the diff. Example: "`syncNote` reads the store, calls `fetch`, and decides the merge in one function (`sync.ts:40-88`)."
2. **The alternative, with an anchor.** The anchor is one of these:
   - A precedent in this repository that does the same job the other way, cited at file:line. Example: "`importNote` in `import.ts:12` takes the remote payload as input and returns a plan, and its caller does the IO."
   - A documented rule of the repository: a rule file, an `AGENTS.md` or `CLAUDE.md`, an architecture doc, or an enforced lint rule. Quote the rule and name the file.
   A general principle with no anchor in this repository is not an anchor. "Functional core, imperative shell is better" is dropped. "The repository's `engineering-values.md` says to push side effects to system edges, and `importNote` does" is posted.
3. **A cost that exists in this pull request now.** Examples:
   - A test in the diff mocks `fetch`, a store, or the clock only to reach a decision that a pure function would take as input.
   - A behavior in the diff has no test, because the mechanism makes the test need that much setup.
   - The diff creates a second source of truth for one value, and names the two places.
   - The diff adds a rule that two places must change together.
   - A consumer reaches into its producer for a decision, and the diff adds a second consumer that copies the reach.
   A cost that appears only "later", "as this grows", or "if someone adds X" is not a cost now. Drop the finding.

Write the alternative as a sketch of the new call site or signature, a few lines at most. Do not write the full refactor.

A design finding is judged by this bar, not by the severity floor below. The panel often rates design findings `insight`. That rating does not drop a design finding that meets the bar. A design finding still needs confidence 70 or higher and the verify step. A design finding whose anchor is a documented rule, and whose mechanism breaks that rule, is an `issue`. Every other design finding is a `suggestion`. Both are `non-blocking`.

When the codebase itself already uses the mechanism widely, and only a documented rule says otherwise, post the finding only when the change adds a new instance of the mechanism. Say in the comment that the existing code does the same, so the author does not read it as a rule that only they must follow. When no documented rule says otherwise, the harmful-convention rule above applies, and the finding goes to the local summary.

**Effects at the edges.** When the repository's rule files say to keep logic pure and push side effects to the system edges, treat that rule as a strong anchor. A function in the diff that both performs IO (network, storage, store reads, the clock, timers, randomness) and makes a decision from the result breaks it. Post that as an `issue (non-blocking)` design finding when the cost is in the diff: usually a test that mocks the IO only to reach the decision, or a decision with no test because the IO makes it hard to reach. The sketch shows the pure core (the decision as a function of plain data, returning a result or a plan) and the thin shell that does the IO around it. Quote the repository rule, not a general principle.

This is one design defect among several. Judge every design candidate by the size of its cost in this diff, whatever its kind. Do not post an effects-at-the-edges finding in place of a larger cost of another kind, such as a second source of truth or a wrong owner. Do not post one on IO that the diff only moves or renames. Do not post one on a function that is already the thin shell: one that does the IO and calls a pure function for every decision.

Post at most two design findings per review. Keep the ones with the largest cost in this pull request.

Severity floor: `minor` (the panel scale's medium level). `blocker`, `major`, and `minor` findings can post. `nit` and `insight` are dropped as a class, whatever their confidence, except for design findings that meet the bar above. A 95-confidence nit is still a nit. High confidence that something is cosmetic is not a reason to post it. The floor only admits a finding to the filter. A `minor` finding still needs the defect, the trigger, and the consequence above, so a style preference rated `minor` is still dropped.

Confidence floor for posting as `issue`, `suggestion`, or `todo`: 70. A finding below 70, or one whose reporter could not determine reachability, posts only as a question under the rule below. Otherwise it is dropped. Unresolved speculation posted to another person's pull request costs them time and costs the rest of the review its credibility.

### Questions

A `question (non-blocking)` comment asks the author for one fact that settles a finding. Post one only when all of these are true:

1. **The finding is real if the answer goes one way.** It names a defect and a consequence at `minor` severity or higher. Only the trigger is open.
2. **The open fact is one the author knows and the code does not show.** Examples: whether a caller outside this repository passes `null`, whether two jobs run on one queue in production, whether an endpoint is called during a migration. A fact that the code, the tests, or a cheap probe can answer is not a question. Read or probe, then post an `issue` or drop the finding.
3. **The verify step ran and left only that fact open.** Name what you checked.
4. **Confidence is 40 or higher.** Below 40, drop the finding.

The comment shape:

- The subject is the question. It asks for the fact, closed-form when it can be: "Can `syncNote` run while `closeNote` is still awaiting the flush?" Never "why was this needed?" or "could this be organized better?". Those stay dropped.
- The discussion has two short parts: what breaks if the answer is yes (the trigger and the consequence), and what you checked that did not settle it.
- No fix and no `suggestion` block. A fix for a defect that may not exist is noise.

Post at most three questions per review. Keep the ones with the worst consequence. A question never carries a `blocking` decoration and never gets `behavior`, so it is never sent to Dev QA for verification.

### Verify every survivor against the code

Before a finding clears the filter, re-read the lines it cites and confirm the trigger it describes is the trigger the code has. A confidence number is a claim, not evidence. A 90 does not survive a fresh read that contradicts it.

Check these specifically, because they are where confident findings fail:

- **Stated durations and windows.** A claimed lost-update window of "hundreds of milliseconds" that the code shows is one lock release is a different finding, and usually not one.
- **Stated races between timers.** Two periodic jobs only race when their intervals and phases allow it. Read the actual values before accepting the race.
- **Maintenance hazards dressed as defects.** "A future field would be dropped here" fails the defect test when every current call site is correct. Drop it. A design finding is not a maintenance hazard when its cost is in the diff now. Check that cost: open the test that it says mocks IO, or the two places it says hold one value. When the cost is not on the lines, drop the finding.
- **Design anchors.** Open the precedent at the cited file:line and confirm that it does the same job the other way. Open the cited rule and confirm that the quote is exact. A precedent that does a different job, or a rule that says something weaker, drops the finding.
- **Author claims used as proof.** A finding the panel cleared because a comment or the PR description says the behavior is intended was not verified. Check the behavior against what users and callers need. The reverse also holds: a "does not match the description" finding survives only when the mismatch is on the lines.
- **Agreement standing in for evidence.** Several agents that flag one line with one pattern label count as one view. When a blocker or major finding turns on behavior you can run cheaply, probe it before posting (call the function on the triggering input, or write a throwaway test), then revert. A probe that contradicts the finding drops it. A finding confirmed by a probe says so in the comment, as "based on running X with Y".

A finding whose trigger does not survive the re-read is dropped, whatever its severity or confidence.

### Worked example

Given a panel that returned: a non-transactional token rotation (blocker, 91), a quota check inside a per-file loop with load-test numbers attached (major, 84), a cache entry that keeps a stale display name for up to one hour after a rename (minor, 78), a destructuring style preference (minor, 77), a naming inconsistency (nit, 88), trailing whitespace (nit, 95), a module-wide refactor suggestion (insight, 70), a note that `syncNote` fetches, reads the store, and decides the merge in one function, so its new test mocks `fetch` and the store to check the merge rule, while `importNote` already takes the payload as input and returns a plan (insight, 76), a note that the whole sync module "would be cleaner as a functional core" with no precedent and no cost in the diff (insight, 72), and a possible partial-write path that only happens if the mobile client retries the upload after a timeout, which the reporter could not determine (major, 52):

Four findings are posted: the token rotation as `issue (blocking)`, the quota loop and the stale display name as `issue (non-blocking)`, and the partial-write path as `question (non-blocking)`: "Does the mobile client retry this upload after a timeout?" The retry policy lives in another repository, so the author knows it and the diff does not show it. The `syncNote` note posts as a design finding, `suggestion (non-blocking)`: it names the mechanism, a precedent at file:line, and a cost in the diff (the mocks in the new test). The other five appear nowhere in the review. The style preference clears the severity floor but names no defect. The refactor suggestion and the "would be cleaner" note are design opinions with no anchor and no cost in the diff.

Given a test pass that returned: `refresh.ts` at 41% branch coverage (major, 88), no test for the rotation error path (major, 80), a suite that stays green when the expiry comparison flips from `<` to `<=` so an expired token is accepted for one more request (major, 86), and a new test that asserts `mockStore.set` was called rather than what was stored (major, 75):

One finding is posted: the surviving `<=` mutant, because it names the behavior that ships, and because someone tidying the comparison to match its neighbors is a likely way to make that edit. The posted comment opens on the user-facing guarantee ("an expired token is refused"), not on the mutation. The percentage is dropped. The untested error path is dropped as written, and would post only if it named what goes wrong when that path runs. The assert-on-the-mock test is dropped unless the behavior it fails to check is itself wrong.

## Local summary

A standalone run ends through `draft-review`, as the Posting section says. Put these lines in `handback`, because `draft-review show` prints them and `create` never posts them. Then write the contribution, and run `draft-review add` on it:

- The `Models:` line.
- A one-line count: how many findings the panel produced, and how many cleared the filter.
- One line listing any convention the structure and naming pass found harmful in the existing project. These are not posted. Omit the line when there are none.

The test findings are summarized with the rest, in one list, ordered with them by severity. Do not print them as a separate section, do not hold them back for a later message, and do not ask about them separately. One summary, one question, one create.

After `add`, print the output of `draft-review show` in chat. It holds the whole body and every inline comment with its file, line, and full text. Ask one question: "Create the pending review?" Wait for the answer.

## Voice

Follow the voice rules in `~/.claude/rules/outside-pr-review.md`. One rule is specific to findings:

- Every posted finding uses the Conventional Comments format in the posture file. Map each finding to its label line:

  | Finding | Label line |
  |---|---|
  | Defect at `blocker` severity | `**issue (blocking):**` |
  | Defect at `major` or `minor` severity | `**issue (non-blocking):**` |
  | Small mechanical defect with an exact fix | `**todo (non-blocking):**` |
  | Coverage finding or coverage gap | `**suggestion (test, non-blocking):**` |
  | Alignment finding, or change-level finding about leftover or duplicated structure | `**suggestion (non-blocking):**` |
  | Change-level finding where the code does something other than its stated purpose | `**issue (non-blocking):**` |
  | Finding whose trigger depends on one fact only the author knows (see Questions) | `**question (non-blocking):**` |
  | Design finding whose mechanism breaks a documented repository rule | `**issue (non-blocking):**` |
  | Design finding anchored on a precedent in the repository | `**suggestion (non-blocking):**` |

  A `security`, `ux`, `performance`, `a11y`, or `i18n` decoration goes before the blocking decoration when the subject does not already make the topic obvious: `**issue (security, blocking):**`.
- Hedge each posted finding lightly, so it reads as a likely bug, not a verdict. Write the subject with "may" ("A close that lands during the upgrade may be dropped for good."), and say in one plain clause of the discussion what the claim rests on ("based on reading through the code and tweaking the tests a bit"). The headline line of the body takes the same hedge. A coverage finding is not a bug in today's code. Its subject is the guarantee, with the same light hedge: "Nothing currently pins that typed cards survive a click outside the modal." A `question` needs no hedge, because the question form already carries the doubt. The hedge sets the tone only. Keep the trigger, the consequence, and any reproduction exact. The filter still decides what gets posted, and the hedge never lets through a finding that failed the filter.
## Internals stay out

Follow the internals rule in `~/.claude/rules/outside-pr-review.md`. The review contains findings about the code and nothing about itself. These parts are specific to a code review.

The test pass is an internal too. A surviving test finding is posted as a finding about the code, interleaved with the others by severity and anchored to its own line. Nothing in the posted review says a test pass ran, groups the test findings together, or labels them as being about coverage rather than about the defect.

The same applies across comments. Do not number or rank findings against each other in the posted text ("the first group", "the cheapest of the three", "my other four comments"), and do not tell the author that a second round happened. Each comment stands on its own defect.

In a coverage comment, evidence about the tests ("deleting this line leaves the suite green") supports the guarantee and the likely edit. It never leads the comment and never replaces them (see Inline comments).

When naming what was examined (clean runs only, below), name the concern in plain language: "concurrency and race conditions", "authentication and access control", "input validation", "query patterns and load behavior". Never the internal name of a lens or agent.

## Body shape

The review body has exactly these parts, in this order. Add no zone headers and no attribution line, because `draft-review` adds both:

1. **A headline verdict line.** One short sentence naming what the review found. Declarative, and phrased as an observation rather than a decision about the pull request's fate: "Two correctness problems, both in the token rotation path." Never "Requesting changes", "Approving", "LGTM", "Two things to fix before merge", or any other phrase that reads as a merge decision. The review is a comment; the body must not imply otherwise.
2. **One paragraph in plain language.** What breaks and what it costs, for a reader who has not read the diff. Walk the mechanism in order: when X happens, Y does Z, so W results. Keep it to one paragraph.
3. **A `<details>` block per unanchored finding.** Only findings that cleared the filter and have no changed line to attach to. Each block: `<summary>` with the Conventional Comments label line and the subject (`<summary><b>issue (non-blocking):</b> subject</summary>`), then the finding in the same what-breaks, what-triggers-it, what-it-costs order, then the fix in one sentence.

Nothing else goes in the body on a run that has findings. No coverage inventory, no list of what was examined, no summary of what looked fine, no closing offer, no restatement of the inline comments.

## Inline comments

Every filtered-in finding that has a changed line attaches to that line.

Verify each anchor against the patch before you write the contribution, as the posture file describes. A finding whose line does not verify moves to a `<details>` block in the body, described by file path alone.

Attach to the closest changed line that relates to the issue. A finding about code a few lines from the edit still anchors to the edit, as long as the connection is clear from the comment text.

Every inline comment is the comment text only. Add no attribution line, because `draft-review` adds it to every comment.

Comment text is the label line, then the finding itself: what breaks, what triggers it, what it costs, and the fix if it is short. The Conventional Comments label and decorations are the only classification in the text. No panel severity names (`major`, `minor`), no confidence numbers, no lens names. For a coverage finding, the fix is the test: name the file, the scenario it drives, and the assertion that fails when the behavior breaks.

When the fix fits in a few lines and replaces lines the comment anchors to, write it as a GitHub `suggestion` block, so the author can apply it with one click. Check that the block replaces exactly the anchored lines and keeps their indentation. In a study of 22,326 AI review comments, comments that contained code were acted on 23.2% of the time, against 4.2% for comments without code (Sun et al., arXiv 2508.18771). When the fix spans other lines or files, describe it in one sentence instead.

A change-level comment's subject is its evidence, not a question. Example: "**issue (non-blocking):** This call may now retry nine times on an upload timeout. The description says this adds retry for upload timeouts, and `withRetry` in `net/retry.ts:22` already wraps this call, so the two retry loops multiply."

**A design comment has four parts, in this order:**

1. **The subject:** the mechanism and its cost in this diff, in one sentence. "`syncNote` may be hard to test as written: its new test mocks `fetch` and the store only to check the merge rule."
2. **The anchor:** the precedent at file:line, or the quoted rule and its file.
3. **The sketch:** the new call site or signature, a few lines in a fenced code block. Not a `suggestion` block, because the change spans more than the anchored lines.
4. **What the sketch buys:** one sentence naming the cost that goes away. "The merge rule then gets a plain input-output test with no mocks."

When the existing code already uses the same mechanism, add one clause that says so.

**A coverage comment is ordered by what the author cares about, not by how the gap was found:**

1. **The guarantee.** The subject after the `**suggestion (test, non-blocking):**` label: one sentence on what a user or downstream system relies on this line for, in their terms: "Typed cards survive a stray click outside the modal." Not "removing `onInteractOutside` leaves the suite green."
2. **The likely edit.** The plausible refactor, feature, or cleanup that would break the guarantee, and why it would look safe to the person making it: "this prop looks like a duplicate of `onEscapeKeyDown`, and nothing tells the next person why both are there."
3. **The evidence.** At most one clause, after the first two: "No current test fails with it removed." Leave out test counts, suite sizes, and a list of every mutation you tried.
4. **The test.** The file, the scenario, and the failing assertion.

Use one guarantee per comment. If several mutants protect one guarantee, merge them into one comment that names the guarantee once. Do not list the mutants.

**A coverage gap with no likely edit gets a short comment:** two or three sentences anchored to the line it covers. It opens with the `**suggestion (test, non-blocking):**` label, names the untested case in user terms, and names the test that would cover it. It has no likely-edit story, no evidence clause, and no bug framing.

> **suggestion (test, non-blocking):** No test pastes text into the dialog and then presses Escape, so nothing checks that the pasted text survives it. A case next to the existing "stays open on Escape" test would cover it.

When several gaps anchor to the same line, merge them into one short comment with one sentence per case.

## Posting

End a standalone run with the sequence in `~/.claude/rules/outside-pr-review.md`: write the contribution, run `draft-review add`, print `draft-review show`, ask one question, and on approval run `draft-review create`. The result for the user is one pending review for this head. The user submits it. While the first draft is still pending, a later run of the other outside-review skill on the same head replaces that draft with the merged review, so one review holds both parts.

When someone else has a pending review on the pull request, `draft-review create` exits with code 3 and changes nothing. The posture file says what to tell the user.

## Clean runs

When no finding clears the filter, say so in chat. Write the contribution with empty `comments` and empty `findings`, and with a short body made of:

1. A headline verdict line stating that the review found no blocking problems.
2. One short paragraph.
3. A list of the concern areas examined, in plain language. Name the test examination among them, in plain words ("what the tests would catch if this broke"), when the test pass produced nothing that cleared the filter. Name the structure and naming examination the same way ("fit with the project's existing layout and naming") when it ran and produced nothing that cleared the filter. Do not name it when it did not run.

The structure and naming pass is an internal, like the test pass. A posted alignment finding is a finding about the code, interleaved with the others by severity. Nothing in the posted review says that a structure or naming pass ran.

That list of examined areas appears **only** on clean runs. On a run with findings it does not appear, because the findings are the substance and the inventory competes with them.

Ask before the create step on the clean review. The user may prefer silence on the pull request.

## Red flags

Any of these means stop and re-apply the filter or the voice rules:

- A contribution body or comment that carries an attribution line or zone headers.
- An inline comment about whitespace, formatting, or import order.
- A change-level comment that asks "why was this needed?" or "could this be organized better?" without citing the existing code, the stated claim, or the leftover structure it rests on.
- A finding cleared because the PR description or a code comment says the behavior is intended.
- An inline comment about naming or file placement that does not state the project's convention with its count, or does not name a concrete cost.
- An alignment comment that argues for an ecosystem guide over the project's own convention.
- A finding you cut from inline that reappears in the body as a question or a note.
- The words "consider", "might want to", "could be cleaner", "nit:", "worth a ticket" in the posted text.
- A body that opens by praising the change.
- A body sentence containing "approve", "requesting changes", "LGTM", "before merge", or "ship it".
- A list of what was examined on a run that has findings.
- Any sentence describing how the review was produced.
- **A comment whose first clause names a kind of review rather than a defect**: "Test coverage pass.", "Second pass.", "A review focused on X." Read every comment's opening sentence alone; this is where internals leak.
- A comment that positions itself against the others: "the first group", "the cheapest of the three", "my other four comments", "a second pass found".
- A posted finding that stops at "this is untested" without naming the behavior that ships wrong.
- A posted coverage finding that does not name the test to add (file, scenario, failing assertion), or that names a test no harness could realistically run.
- A coverage comment that opens on the mutation ("If this line is deleted, all N tests still pass"). The author reads it as "why should I care that you broke it this way?"
- A full-shape coverage comment with no likely edit a real person would make. It belongs in the short coverage-gap form.
- A comment that opens with "Possible bug here:" or "Possible coverage gap:" instead of its Conventional Comments label line.
- A design comment with no file:line precedent and no quoted repository rule, one whose cost appears only "later" or "as this grows", one that writes out the full refactor, or a third design comment in one review.
- A design finding dropped because the panel rated it `insight`, when it met the design-finding bar.
- A `question` that the code, the tests, or a cheap probe could answer, that asks about purpose or organization, that carries a fix, or that is the fourth question in the review.
- A label line whose label or decoration does not match the mapping table under Voice: a `blocking` decoration below `blocker` severity, an `issue` label on a coverage finding, or a missing `test` decoration on one.
- A short coverage-gap comment that invents a future edit, frames the gap as a bug, covers code the pull request does not touch or depend on, or runs past three sentences.
- Test counts or suite sizes ("all 1384 tests in 43 files") in a posted comment or body.
- A coverage percentage, a line-coverage number, or a coverage-tool name in the posted text.
- Test findings grouped together, posted after the others, or surfaced in a second message.
- The word "I" attached to a preference rather than an observation.

## What NOT to do

- Do not submit a review. Do not set a review event. Never write `APPROVE` or `REQUEST_CHANGES`.
- Do not run `draft-review create` without an approval that answers the question you asked.
- Do not post a finding whose anchor you could not verify against the patch.
- Do not change another person's pending review. When one exists, `draft-review create` exits with code 3 and changes nothing.
- Do not write into another person's review body, and do not edit or re-prefix the comments they wrote.
- Do not apply fixes or push commits. This skill reads and comments; the test pass's mutations are reverted, never committed and never suggested as the change.
- Do not report a finding count in the posted body. The comments speak for themselves.
- Do not re-post a finding the pull request already carries as a comment. Fetch existing comments and match on the defect, not the location.

## Decision references

- Shared outside-reviewer posture and posting: `~/.claude/rules/outside-pr-review.md`
- Panel process and dispatch: `~/.claude/skills/expert-review/SKILL.md`
- Structure and naming lenses: `~/.claude/rules/project-structure.md`, `~/.claude/rules/naming-conventions.md`
- Panel output contract: `~/.claude/rules/panel-contract.md`
- Agent mode contract: `~/.claude/skills/agent-modes/SKILL.md`
