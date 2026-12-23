---
name: proofread
description: Adversarial proofreading panel for a finished document (book, report, paper, manual; PDF or rendered HTML or Markdown). Lens agents hunt defects, each finding is checked against the page, and one ranked report results. Read-only. Use after a final build, before readers see it.
argument-hint: "<document path> [--witness <path>] [--rounds N] [--pages A-B | --pages 1,2,20-22 | --sample N] [--lens <name>...] [--known <file>] [--rulings <file>] [--against <earlier report>]"
---

# Proofread

Panel-style proofreading of a finished document. Every lens assumes the document has defects and
hunts for them. The skill is read-only: it reports, and the caller fixes.

This is `/expert-review` for a printed artifact. The unit of review is the page a reader sees, not
the source that produced it.

## Rules

1. **Read-only.** Never edit the document, its source, its data, or its build. Never rebuild it.
2. **Every finding cites the page.** A finding names the printed page (and the PDF page index when
   they differ) and quotes the exact text, or describes the exact region for a visual defect. A
   finding without a page citation is dropped at verification.
3. **Adversarial by default.** Each lens prompt says: "This document has defects in your lens. Find
   them. 'No findings' is a claim you must defend with what you checked." A lens that reports
   nothing lists the checks it ran and the pages it covered.
4. **A defect is a class until proven single.** For every confirmed finding, search the whole text
   for the same defect elsewhere (one heading set in the wrong style means a search of every
   heading at that level; one misspelled term means a search for every spelling of that term). Report the count and up to ten locations.
5. **Name the layer to fix.** Each finding says where the fix belongs: the source data, the
   template or style, the build code, or a project rule that is missing. The document is the
   symptom. Prefer the layer that fixes every document, not this one.
6. **Agents never claim to have run or edited anything** their tools cannot do. Lens agents read
   the document, its text and zoomed crops only.

## Lenses

| Lens | Agent type | Looks for |
|---|---|---|
| `typography` | `visual-hierarchy` | Type scale, weight and case, spacing, rivers, widows and orphans, overfull or crowded lines, alignment, heading rhythm, small caps, running heads, page balance, ugly breaks, anything that makes the page less beautiful |
| `structure` | `general-purpose` | Headings and their levels, sections that read as one unit, cohesion between parts, order, missing or doubled headings, numbering, stray source line breaks, apparatus that leaked from the source layout (brackets, page references, all-caps runs) |
| `orthography` | `general-purpose` | Spelling, diacritics and accents, punctuation, capitalization, hyphenation at line ends, scan or conversion residue (odd characters, joined or split words), consistency of one word's spelling across the document |
| `reader` | `general-purpose` | Reads as the intended reader (the project file names that reader; default: a careful newcomer to the subject). Flags each place that reader stalls: an undefined term, a construction or step with no help where help is the document's job, a note or caption that does not fit its context, an example that does not match its claim, a jump the text never explains |
| `matter` | `print-production` | Title page, copyright page, front and back matter order, running heads, folios, blank pages, glossary and index form, page geometry |
| `notes` | `general-purpose` | Footnotes, endnotes, glosses, captions, cross-references and the bibliography: numbering, placement, each note's sense where it stands, tool or source shorthand that leaked, entries that repeat or contradict, references that point nowhere, doublings: a note that quotes or reprints text the body already gives in full on the same page or spread (a cited verse the body quotes whole, a definition the text just stated); the sweep compares every quotation note with the body text it anchors to |
| `annotation` | `general-purpose` | Every annotatable item is annotated as fully as a reader could use: references and citations (with the cited text where the document can carry it), hard constructions, dates in an unfamiliar system, abbreviations, names, foreign words, numbers and units, terms of art. Lists each item that carries no annotation or a thinner one than its siblings. When the document has no mechanism for a kind of annotation, the finding's layer is `feature` |
| `rights` | `copyright-and-permissions` | Source citation, notices, attribution, licence statements on the copyright page |
| `fidelity` | `general-purpose` | Adherence to the original document. Aligns the printed text with the witness the project file names (a source text, an OCR of the source, or scan images) and reports every difference no ruling covers: an omitted, added, repeated or transposed word or line; a changed word, number or name; a lost, merged or split paragraph; a heading whose wording, level or place changed; dropped apparatus (paragraph or verse numbers, page references, sigla, brackets); changed punctuation that changes the sense. Normalizations a ruling allows (marks added, spelling regularized, apparatus restyled) are not defects; the lens cites the ruling instead. Each difference names both readings and the witness location |
| `parallel-sense` | `general-purpose` | Applies only when the document sets a text beside its translation (facing pages, parallel columns, interlinear lines) and also explains words of the text (glosses, a vocabulary block, a glossary). For each explained word, finds the word or phrase the translation uses for it in that passage. Reports each gloss that does not cover that sense: the gloss names other senses only, or the sense it gives contradicts the translation. When the translation is loose or idiomatic and no word maps to the glossed word, the lens says so and makes no finding. Severity `major` when a reader who compares the two columns sees the mismatch. The layer is the gloss data, and the fix adds the sense from a dictionary the project file names. The sweep checks every occurrence of the lemma, and then every gloss of the same kind (for example, all glosses that list only a physical sense where the text is abstract) |

Default panel: all nine general lenses, plus `parallel-sense` when the document has a parallel
translation and word glosses. `--lens` narrows it. The project file can add lenses (see below).
Two lenses on one page are normal; the verification round merges duplicates. `parallel-sense`
is a text lens: it reads the page texts of its own pages. A verifier for it belongs to the
**sense** group and quotes a dictionary entry for each sense it confirms is missing.

## Project file

Read `<repo>/.claude/proofread.md` when it exists. It supplies:

- The style guides and rules every lens must apply (paths). Read each one and pass the relevant
  parts to each lens. Project rules outrank the lens's general taste.
- The intended reader, for the `reader` lens.
- Extra lenses, each with a name, an agent type, and what it looks for. A project lens runs in
  every round, like the default lenses.
- Known open items to ignore (defects already tracked), with their tracking reference.
- Domain checks a lens must run (for example, which word classes always carry a length mark).
- What help the document promises its reader (for example word glosses but no grammar notes), so
  a lens can tell a defect in a promised feature from a request for a new one.
- Reference sources a verifier must quote (local dictionaries, style manuals), and where the
  witnesses for the text are (scan images, or an independent OCR text).
- Where a book or document keeps its own rulings and its owner's review items.

## Inputs beyond the document

- `--rulings <file>`: the document's own editorial rulings. Every lens and verifier reads them. A
  finding that contradicts a ruling gets the verdict `ruling`: it is not a defect, and it can be
  an insight that questions the ruling. When the project file says where rulings live, find them
  there when the flag is absent.
- `--known <file>`: defects the owner already reported, one per line. A lens records each one it
  sees with `"known": true` and spends no more effort on it. A test run uses the count of known
  items found to measure recall. When the project file says where review items live, read them
  there.

When the file does not exist, run the default panel with no project rules, and say so in the report.

## Process

### 1. Prepare

Each lens reads the document in the form that suits its job:

- **Text lenses** (`orthography`, `notes`, `reader`, `parallel-sense`, and text-only project lenses) read the
  extracted text. Text gives exact characters: a macron, an accent or a ligature is a code point,
  not a few pixels. It is also far cheaper than page images.
- **Visual lenses** (`typography`, `structure`, `matter`) read the PDF itself with the Read tool
  and its `pages` parameter (at most 20 pages per call). The Read tool returns each page as an
  image at about 72 dpi. That is enough for layout, spacing and hierarchy, and too coarse to judge
  a diacritic.
- **A zoomed crop** settles a small detail any lens doubts (a mark, a hyphen, a superscript):
  `pdftoppm -r 300 -png -f N -l N -x X -y Y -W W -H H <doc> <dir>/zoom/NNN`, then Read the image.

```bash
pdfinfo <doc>                       # page count, page size
pdffonts <doc>                      # fonts embedded, Type 3, missing ToUnicode
pdftotext -layout <doc> <dir>/text.txt
for n in $(seq 1 <pages>); do pdftotext -layout -f $n -l $n <doc> <dir>/pages/$(printf %03d $n).txt; done
```

`<dir>` is `<scratchpad>/proofread/<doc basename>-<timestamp>/`.

Check the text against the page before any lens reads it. `pdftotext` turns some ligatures into
stray characters (the ffi ligature can come out as `Ï`). Count the characters outside the
document's expected scripts, compare a few against the page image, map the known artifacts back
in the page texts, and list any that remain in the brief so no lens reports them as misspellings.

Check that the document is current. When the caller's project has commits newer than the
document's build time that touch its renderer or data, say so at the top of the report: findings
on a stale build are input for the next build, not verdicts on it. When fixes sit on an unmerged
branch, give the verifiers its path: each finding then records `fixed_on_branch` (yes, no or
partly, from the diff), so the caller does not fix a defect twice.

When the build log is on disk, put its path in the brief. The typesetter's own warnings
(`Overfull \hbox`, `Underfull`, missing glyphs) are evidence a page image hides: grep them, cite
each one by page, and count them across every build of the document.

For HTML or Markdown, print to PDF
first with the project's own renderer when it has one, else headless Chromium, and say which.

When `pdffonts` shows a font without a `ToUnicode` map, or a spot check of the text against a page
image disagrees, the text is not trustworthy: say so in the report, and give the text lenses the
pages through the Read tool instead.

**Each round-1 agent reads its own pages.** Deal the pages out so that no two round-1 agents read
the same page. Visual and text agents alike get only their own pages (text agents get the page-text
files for those pages, not the whole text). Deal by spread, so a page and its facing page always go
to one agent. Give the title page and the copyright page to the agent that carries `matter`, and
the first page of each back-matter section to the agent whose lens reads that section (`notes` or
`matter` for a glossary or index). Deal the rest of the spreads at random, spread evenly through
the document, so each agent gets about the same number of pages from the front, middle and back.
Overlap only when the arithmetic forces it: when the document has fewer spreads than the agents
need in total, give each spread to the same number of agents (plus or minus one), chosen at random,
and never give one agent the same spread twice. Use a fixed random seed, and write each agent's
page list into the brief, so the deal can be repeated. Split an agent's pages into calls of at most
20 pages, so one call is one Read.

**The `fidelity` lens reads the whole text, never a sample.** It aligns the document text with the
witness text by machine first (a word-level diff after both are normalized the way the rulings
allow), then reads every remaining difference. Without a witness in the project file or a
`--witness <path>` argument, the lens reports that it has none and stops; it never guesses the
source.

**Sampling.** The default for a document over 30 pages is `--sample 12`: each round-1 agent reads
12 pages (6 spreads) of its own, so a panel of four agents reads 48 different pages. The class
sweeps run over the whole text, so every confirmed class still covers the whole document. Pass
`--pages 1-<last>` for a full read: the pages are then split among the agents with no overlap.
`--sample N` sets the pages per agent.

**Panel size.** Keep the panel under ten agents per round. Merge lenses before adding agents: one
visual agent can carry `typography` and `matter`, and on a sample of ten pages or fewer one text
agent can carry `notes` and `annotation`. When the document needs more chunks, give one agent
several chunks, not more agents.

**Models.** Round-1 lenses run on a mid-tier model (sonnet). Verifiers run on the most capable
model, because they overrule round 1.

**The brief.** Write `<dir>/brief.md` once: the document path, the pages, the page-text paths, the
zoom command, the extraction artifacts, the rules and rulings paths, the known items, the open
items to ignore, the promised help, the finding format, the output path pattern, and the
read-only line. Each lens prompt is its charge plus the brief's path.

### 2. Round 1: the adversarial panel

Dispatch every lens in one message so they run in parallel. Each prompt carries:

- The lens's charge from the table, and the adversarial line from rule 3.
- The page range, the document path for the Read tool, and the paths of the page texts.
- The project rules that bind this lens, quoted or by path.
- The known open items to ignore.
- The finding format below, and the path of its findings file.

Finding format, one JSON object per line in `<dir>/r1-<lens>-<chunk>.jsonl`:

```json
{"lens": "orthography", "page": "12", "pdf_page": 14, "quote": "recieve",
 "defect": "misspelling", "should_be": "receive",
 "severity": "major", "layer": "data|template|code|rule|feature", "class_hint": "every ie/ei transposition"}
```

Severity: **blocker** (wrong text, a reader is misled, or a stated project rule is broken on the
title or copyright page), **major** (a visible defect a careful reader notices: a missing mark, a
broken heading, an unreadable gloss), **minor** (inconsistency or roughness), **nit** (taste),
**insight** (a pattern worth a decision). A finding whose layer is `feature` (the document has no
mechanism for it yet) is rated by the reader's need, and the report lists it under "Feature
requests", apart from defects.

### 3. Round 2: verify and sweep

Verify each lens as soon as it reports, in a pipeline; do not wait for the slowest lens. Group
verifiers by the evidence they need, at most about 50 findings each:

- **text**: exact characters, spelling, marks and note form (`orthography`, `notes`);
- **sense**: meaning in context and the reader (`reader`, `parallel-sense`, project sense lenses, `ocr`);
- **witness**: the source against the print (`fidelity`). The verifier reopens the witness at the
  cited place, and the scan image when the witness is an OCR text, before it confirms a difference;
- **page**: images and the code that produced them (`typography`, `structure`, `matter`,
  `rights`).

A verifier did not see round 1's reasoning. It gets the findings files, the brief, and the
rulings. For each finding it:

1. Opens the cited page and checks that the quote is there and the defect is real. It checks the
   claim itself (a quantity, a sense, a mechanism in code) and quotes its evidence from a source
   the project file names; a claim it cannot support with a quoted source is `unverified`, not
   confirmed. Verdict: `confirmed`, `rejected` (with why), `taste` (real but a style choice the
   rules do not settle), `ruling` (contradicts a stated ruling), `feature` (real, but the
   document has no mechanism for it yet), or `unverified`.
2. For a confirmed finding, sweeps the whole text for the class (rule 4) and records the count and
   locations.
3. Then hunts, adversarially, for one more defect the round-1 lens missed on the same pages.

The verifier writes `<dir>/r2-<lens>.jsonl`.

### 4. More rounds

`--rounds N` (default 2, minimum 2). Each round after the second is a fresh adversarial pass by a
lens that has not seen the document yet, told only which defect classes are already known, on the
pages with the most confirmed findings. Stop early when a round confirms nothing new.

### 5. Report

Write `<dir>/report.md` and give the user its path and the summary:

- One line: document, pages, rounds, lenses, findings confirmed / rejected / taste.
- Findings ranked by severity, then by class size. Each: page, quote, defect, should-be, layer,
  class count with locations, lens.
- A "Classes" section: each defect class once, with its count, so the caller fixes causes, not
  instances. Put it first, under a short "Summary for the caller".
- A "Feature requests" section, apart from defects.
- A "Decisions for the owner" section: findings that question a ruling, and costs of a ruling the
  owner has not seen.
- A "Coverage" section: per lens, the pages read and the checks run. Gaps stated plainly.
- Rejected findings in a collapsed list, with the verifier's reason.

With `--against <earlier report>`, mark each class as fixed, still present, or new, so a rebuild
can be checked against the last proofread.

Do not fix anything. Hand the report back.

## Red flags

- A finding with no page or quote in the report.
- A lens that says "no findings" without its checks.
- A class reported as a single instance with no sweep.
- Any edit to the document, its source or its data.
- One round only.
- A verdict on a sense, quantity or mechanism with no quoted evidence.
- A finding that contradicts a stated ruling reported as a defect.
- A fix proposed for the document itself when the project has a source or a rule layer.
