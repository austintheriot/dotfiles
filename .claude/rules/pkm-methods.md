---
paths:
  - "__agent_only_never_match_at_startup__/**"
last-verified: 2026-11-30
---

# Note-making methods: the marks are on the person, not on the paper

**Thesis.** A note system is worth what it makes its owner able to think, say and write without it. The archive is secondary. Every serious tradition says this in its own words. Erasmus (1512): some people "hold vast stores, as if laid up in a storeroom, yet are wonderfully poor and naked when they speak or write." Quenstedt: "Ne scrinia nostra doctiora sint, quam ingenia nostra" ("Do not let your book be more educated than your mind"). Alison Kidd (1994): knowledge workers "rarely consult their filed information", and the value of note-making is the mark it leaves on the knowledge worker. Luhmann: "without writing, there is no thinking." The learning-science evidence points the same way. Generation and retrieval build knowledge. Collecting, highlighting and rereading do not.

**Operational question:** "What does this note, structure or habit force the owner to *generate, decide, or retrieve*, and what output will consume it?" A practice that forces neither generation, a decision, nor retrieval, and that feeds no output, is storage. Storage has a place (reference material, sources, admin), but it is not learning and it is not expertise.

**Empirical priority** (what goes wrong most often in real vaults, highest first):

1. **Collecting without processing.** Clippings, highlights and imported quotes grow faster than the owner's own writing. (Tietze's "collector's fallacy". Erasmus and Quenstedt named it first.)
2. **Review by rereading.** The owner reviews notes by looking at them, which produces fluency without recall.
3. **No output loop.** Notes feed no sermon, lesson, essay, disputation or decision, so nothing tests them and nothing shows which notes are bad.
4. **Structure work replacing thinking work.** Folder schemes, tags, templates and plugins tuned instead of notes written.
5. **Heading failure.** Headings too general ("God"), too narrow, sentence-shaped, synonym-duplicated, or forced into a preset grid that does not fit the material.
6. **Granularity failure in either direction.** One-sentence fragments with no argument, or long dumps that are about five things at once.
7. **Orphans and black holes.** Notes filed without a link at write time, never seen again.
8. **Lost provenance.** Excerpts without a full citation, an edition, or a marker of whether the words are the source's or the owner's.

This file covers method. Tool mechanics (syntax, properties, Bases, plugins, safe edits on disk) belong to `~/.claude/rules/obsidian.md`.

## Volatile surface

`last-verified` (see frontmatter, do not restate the date here). Most of this file is durable: learning science moves slowly, and the history does not move. These rot:

| Claim class | Rots | Re-verify at |
|---|---|---|
| Steph Ango's vault conventions | 6 to 12 months (living page) | https://stephango.com/vault |
| PARA and Building a Second Brain (BASB) framing | Yearly | https://fortelabs.com/blog/para/ |
| Linking Your Thinking (LYT) framework names (ACCESS became ACE) | Months to a year | https://blog.linkingyourthinking.com/notes/lyt-glossary |
| Johnny.Decimal packs and rules | Months | https://johnnydecimal.com |
| Spaced Repetition plugin features (FSRS) | Months | https://github.com/st3v3nmw/obsidian-spaced-repetition/releases |
| AI-and-learning studies (Kosmyna preprint, Bastani) | Months: early, small, partly unreviewed | arXiv:2506.08872, PNAS |
| Luhmann archive digitization | Yearly (project to 2030) | https://niklas-luhmann-archiv.de |
| CPH translations of Gerhard and Chemnitz (volumes in print) | Yearly | cph.org |

## 1. The evidence base

### 1.1 What is known, and what is not

**No controlled study tests any named personal knowledge management (PKM) method.** No experiment isolates Zettelkasten, evergreen notes, BASB, PARA, Maps of Content (MOCs), LYT or a loci communes book against an alternative, on learning or on writing output. The one peer-reviewed "Zettelkasten" experiment found (Malashenko et al. 2023) bundles it with spaced repetition and cannot isolate it. Blog statistics such as "University of Hamburg found 34% better retention" have no traceable source. Treat them as fabricated. Every method's evidence is practitioner testimony plus a mapping onto lab mechanisms. Say so plainly when advising.

What does exist is evidence about **mechanisms**. Judge any practice by which mechanism it engages.

### 1.2 Mechanism table

| Practice | Mechanism | Evidence | Verdict |
|---|---|---|---|
| Writing a note in your own words from a blank page | Generation effect | Bertsch et al. 2007 (86 studies, about 0.40 SD, headline from a citing paper). McCurdy et al. 2020, *Psychon Bull Rev* 27:1139-65 (310 experiments): "lower constraint generation led to significantly better memory" | Backed |
| Rigid fill-in templates for reading notes | High-constraint generation | McCurdy 2020: more constraint, smaller benefit | Weaker than free writing (inferred) |
| Closed-book explanation, flashcards, a cue question per note | Retrieval practice | Roediger & Karpicke 2006: rereading wins at 5 minutes, testing wins at 2 days and 1 week. Karpicke & Blunt 2011, *Science*: retrieval beat concept mapping (d = 1.50), including on inference questions | Strongly backed |
| Building concept maps, graphs, MOCs | Elaboration and organization | Nesbit & Adesope 2006 (55 studies): small-to-large gains, heterogeneous. Schroeder et al. 2018: constructing maps g = 0.72, studying given maps 0.43 (snippet-level). Lost to retrieval in Karpicke & Blunt | Better than passive study, worse than retrieval |
| Highlighting, bolding (progressive summarization layers 2 and 3), auto-imported highlights | Highlighting | Dunlosky et al. 2013, *PSPI* 14(1): low utility. Learners over-mark. Can hurt inference questions | Against, for understanding |
| Rereading notes as review | Rereading | Dunlosky 2013: low utility. The fluency illusion | Low |
| Summarizing a source | Summarization | Dunlosky 2013: low as a category, because quality depends on skill. Own-words summary beats highlighting | Conditional |
| Asking "why is this true?" in the note | Elaborative interrogation, self-explanation | Dunlosky 2013: moderate | Backed |
| Spaced review | Distributed practice | Dunlosky 2013: high. Nielsen 2018 (anecdotal) | Backed for retention |
| Writing essays, sermons, lessons from notes | Writing to learn | Graham, Kiuhara & MacKay 2020: 56 experiments, grades 1-12, effect size 0.30 | Modest, real (school-age data) |
| Handwriting instead of typing | Encoding depth | Mueller & Oppenheimer 2014 failed or weakened on replication: Morehead, Dunlosky & Rawson 2019 mixed, Urry et al. 2021 failed. Flanigan et al. 2024 meta-analysis g = 0.248 for handwriting plus review (unverified) | Small at most, contested |
| Capturing, bookmarking, clipping everything | None | Kidd 1994: of 28 researchers, 64% kept notes for years, and 44% of those rarely looked back | No backing. A metacognitive illusion |
| Folder taxonomies, tag schemes | Retrieval aid for the archive, not for the head | No learning evidence | Neutral for learning |
| Cornell notes | Retrieval, only if the cue column is used for self-testing | Mixed. Better notes without achievement gains in one 2013 study | Only the retrieval part is backed |
| AI summary pasted into the vault | No generation, someone else's selection | No direct study. Analogues: Bastani et al. 2025 *PNAS* (unguarded GPT: +48% in practice, -17% on the exam without it; a guarded tutor matched control). Kosmyna et al. 2025 (preprint, n=54): essay writers using an LLM could not accurately quote their own essays | Against, by mechanism (inferred) |

### 1.3 Learners' intuitions run backwards

In Karpicke & Blunt 2011, 75% of students predicted that concept mapping would work as well as retrieval or better. Retrieval won for 84% of them. In Roediger & Karpicke 2006, rereading feels better at 5 minutes and loses at a week. **A vault that feels productive is no evidence that learning happened.** Matuschak: "Note-writing practices provide weak feedback." Ahrens: "We don't experience any immediate negative feedback if we do it badly." Advice must therefore rely on mechanism and on an output test, not on how a practice feels.

### 1.4 Expertise

- Deliberate practice explains about 26% of performance variance in games, 21% in music, 18% in sports, 4% in education and under 1% in professions (Macnamara, Hambrick & Oswald 2014). The core violin finding did not replicate (Macnamara & Maitra 2019). Ericsson's defenders say the definitions were too broad. That argument is live.
- Experts organize knowledge by deep principle, novices by surface features (Chi, Feltovich & Glaser 1981). Chunking (Chase & Simon) is the classic model of expert memory.
- **Consequence:** notes build expertise only as inputs to performance with feedback: writing that other people read and answer, problems solved, sermons preached and heard, questions answered closed-book, predictions checked. A note that never meets a task cannot be graded, so the system cannot improve.
- Organizing notes *by principle* (a locus on justification, with its causes, definition and antitheses) is closer to expert organization than organizing by source or by date. That is the strongest argument for topical loci, and it is an inference, not a tested result.

## 2. The modern methods

### 2.1 Luhmann's Zettelkasten: what the archive shows

Primary sources: Luhmann, "Kommunikation mit Zettelkästen" (1981; English by Manfred Kuehn, https://luhmann.surge.sh/communicating-with-slip-boxes). Johannes F.K. Schmidt, "Niklas Luhmann's Card Index: The Fabrication of Serendipity", *Sociologica* 12(1) 2018, the archival ground truth.

- About 90,000 A6 cards. Collection I (about 1951-1962): 23,000 cards in **108 topical sections**, keyword index of about 1,250 entries. Collection II (1963-1997): 67,000 cards in **11 top-level sections**, index of 3,200 entries.
- **The top level was topical.** Collection II's top sections match the table of contents of an unwritten book. Schmidt: the order is "a historical product of Luhmann's reading and research interests", with "loose coupling" between levels.
- **Placement needed only a local fit.** A new card needed "some relation to the previous entry". Luhmann: "decide against the systematic ordering in accordance with topics and sub-topics and choose instead a firm fixed place." "The fixed filing place needs no system."
- **Numbering** (1/1, 1/1a, 1/1a1, up to 13 characters) did not reliably encode relations. Schmidt's footnote 12: Luhmann broke his own alternation rule, and "the number on its own does not really inform about the relations".
- **Links:** about 50,000 in total. Three kinds: outline cards (which Schmidt says do not use the web's potential), hub cards listing up to 25 references at a section start (the ancestor of the MOC), and single references to distant cards.
- **The keyword register was sparse by design:** 1 to 4 entry points per term. Luhmann rebuilt it four times. There was no table of contents.
- **Failure inside his own box:** "parts of the file that are poorly linked with other parts tend to remain isolated later on and hence fade away."
- **Reading notes were not excerpts.** "When reading, I always have the question in mind of how the books can be integrated into the filing system." Rough notes by day, new cards in the evening.
- **Browsing without a question fails:** "one risks getting lost in the depths of the file."
- **Maintenance cost:** Sascha Fast's notes on a Schmidt lecture: working with the box "consumed most of his time, not the actual book writing."

**Myth corrections.**

- "70 books and 400 articles thanks to the slip box" is a blog-era framing (traced to 2019). Schmidt: "more than 500 titles". It is n=1, confounded by a full-time professorship and one lifelong theory project. Nobody counts the slip-box keepers who produced nothing.
- "Luhmann invented the Zettelkasten." Chris Aldrich: the broad tradition is a commonplace book kept on slips, practiced since Gessner (1548) and Harrison's "ark of studies" (1640s). Luhmann's variant is "only the tiniest tip of the iceberg." No evidence shows that Luhmann knew Harrison or Placcius, and his key move was the opposite of theirs: he rejected topical order.
- "Write it in your own words" is not in the 1981 text. It comes from later interpreters (Ahrens and others).

### 2.2 Sönke Ahrens, *How to Take Smart Notes* (2017)

- Fleeting notes (discard after processing), literature notes (brief, own words, with bibliographic details), permanent notes (self-explanatory, linked), project notes (outside the box).
- Key question: "In which context will I want to stumble upon it again?" rather than "Under which topic do I store this note?"
- Critique from inside (F. Lengyel, zettelkasten.de 2022): "The most important type of note doesn't have a name." Ahrens uses "literature note" and "permanent note" ambiguously. That ambiguity plausibly explains why practitioners turn literature notes into quote dumps.

### 2.3 Andy Matuschak, evergreen notes

- "Evergreen notes are written and organized to evolve, contribute, and accumulate over time, across projects." Atomic, concept-oriented, densely linked. "Prefer associative ontologies to hierarchical taxonomies." Titles work like APIs.
- On atomicity: "only about one thing", but "If your notes are too fragmented, you'll also fragment your link network", and "There's no clear litmus test."
- Tags are "quite a low-signal way of describing relationships."
- Writing pipeline: write durable notes, link them into an outline, fill gaps, concatenate, rewrite. He does use outlines. "The outline is the enemy" misreads him. The real dispute is a fixed plan before thinking against a revisable outline.
- **His self-critique is the most valuable part:** "'Better note-taking' misses the point; what matters is 'better thinking'." "Note-writing practices provide weak feedback." "People who write extensively about note-writing rarely have a serious context of use." "Collecting material feels more useful than it usually is." "Most texts aren't worth writing detailed notes about." His page "Note-writing practices are generally ineffective" cites no evidence. He is honest about that.

### 2.4 Tiago Forte: BASB, PARA, progressive summarization

- **PARA:** Projects (short-term, with a goal), Areas (ongoing responsibility), Resources (interests), Archives (inactive). "Organize by actionability", not by subject.
- **Progressive summarization:** layer 1 excerpt, layer 2 bold, layer 3 highlight the bold, layer 4 own-words summary, then remix for a small minority. Stated purpose: discoverability for a future self. Retention is explicitly not the goal: "you won't have to worry about memorizing it."
- **Mapping:** layers 1 to 3 are the low-utility techniques. Only layer 4 is generation. BASB optimizes for findable documents. Learning science optimizes for retrieval from the head. That is the central conflict, and Forte states his side of it openly.
- **Strongest case for Forte:** for admin, project and reference material, organizing by actionability is defensible, and Kidd's finding that unread material cannot be classified sensibly supports "just in time" processing.
- Critiques: Christian Tietze, "The Collector's Fallacy" (2014): "'to know about something' isn't the same as 'knowing something'." Curtis McHale (2022) and Eva Keiffenheim (unverified wording).

### 2.5 Nick Milo: LYT, MOCs, ACE

- MOC: "a note that mainly has links to other notes". Home note: the entry point to the MOCs. ACE folders: Atlas (knowledge), Calendar (time), Efforts (importance).
- The MOC is a response to the "mental squeeze point", where material starts to overwhelm. It is not an up-front taxonomy.
- An MOC is the same structure as Luhmann's hub cards and zettelkasten.de's "structure notes". Tietze warned that hubs go "very shallow".
- **The failure mode:** an MOC that is a link list with no claims, no order and no argument.

### 2.6 Steph Ango (Obsidian CEO)

"How I use Obsidian" (stephango.com/vault): "I avoid folders because many of my entries belong to more than one area of thought." Notes in the root, a `categories` property as the main organizer, templates for almost every note, ratings 1-7, "link the first mention of something", "Unresolved links are important because they are breadcrumbs for future connections", pluralized categories and tags, `YYYY-MM-DD` everywhere, fractal journaling, a manual "random revisit" every few months. He declines LLM maintenance of the vault. "File over app": the files matter more than the tool.

### 2.7 Johnny.Decimal (Johnny Noble)

Areas, categories, IDs (`15.22`). At most 10 areas, 10 categories per area, 100 IDs per category. Against nesting: you would "never know which box to open to find the next box." It is a filing system for "organising information and computer files", not a method for developing ideas. It fits a vault's admin and reference layer, not idea notes that belong in many places.

### 2.8 Holiday and Greene's notecards

Ryan Holiday learned the system as Robert Greene's research assistant. Mark passages while reading, **wait two to three weeks**, then transcribe the ones that still matter onto 4x6 cards with a theme in the corner. Duplicate a card when it fits several themes. Most cards are quotes with attribution. Each project gets its own card set, rearranged by hand. **This contradicts "quotes without own words always fail".** It works when the output is quote-shaped and anecdote-driven, and when the arguing happens at project assembly. It fails when the goal is understanding. The delay is a selection filter, the same as Quenstedt's diary-before-loci rule.

### 2.9 Spaced repetition and incremental reading

- Michael Nielsen, "Augmenting Long-term Memory" (2018): about 4 to 7 minutes of total review per card over 20 years. Add a card if the fact is worth 10 minutes of future time. Make questions atomic. Avoid yes/no questions and orphan cards. **Write your own cards**: making them is elaboration. Cards made for a hypothetical future are "cold and lifeless". "Programmer's efficiency disease" is his name for tuning the system instead of using it. He admits the evidence is anecdotal and transfer is untested.
- Matuschak and Nielsen's Quantum Country (mnemonic medium) reports high retention. Matuschak calls recall a "misleading proxy" for understanding.
- Piotr Wozniak's incremental reading (SuperMemo, about 2000): import, extract, extract of extract, cloze, spaced review. The only PKM pipeline that ends in retrieval by construction. Its extraction stage is highlighting. Its value is the cloze stage. No controlled studies.

## 3. The commonplace and loci communes tradition

A general model knows the outline of this tradition and gets the details wrong. The details matter here, because the user reads the sources.

### 3.1 Three senses of *locus* (keep them apart)

1. **Seat of argument (dialectical topic).** Cicero, *Topica* 7-8: "licet definire locum esse argumenti sedem." A locus is a **question you ask of any subject**: definition, genus and species, causes, effects, contraries, comparison, circumstances. It produces arguments. It does not store them. Aristotle calls a topic an "element" under which many enthymemes fall (*Rhetoric* 2.26).
2. **Commonplace as set piece.** Cicero, *De inventione* 2.48: a prepared amplification on a general theme, usable in many speeches.
3. **Heading for stored material.** The humanist notebook heading (virtue, friendship, death, and their opposites). Marc van der Poel (2016) derives it from the "places" of the memory art (*Ad Herennium* 3.28-40, Quintilian 11.2). Aristotle already advises filing excerpts under heads such as "soul" and "god" (*Topics* I.14).
4. **A fourth, separate sense: Melchior Cano**, *De locis theologicis* (Salamanca 1563): ten loci as **sources of authority** (Scripture, oral tradition, the Catholic Church, councils, Fathers, the Roman Church, scholastics, natural reason, philosophers, history). They answer "how much does this weigh?", not "where does this belong?"

**Consequence for a vault.** An MOC or a tag is a sense-3 locus. A sense-1 locus is a different tool: a fixed checklist of questions run against every concept note. Most PKM advice has only sense 3. The tradition kept both, and the checklist is the part a vault most lacks. A vault also needs Cano's axis (source weight) separately from the topic axis.

### 3.2 Agricola and Erasmus: the humanist method

- **Rudolph Agricola**, *De inventione dialectica* (completed 1479, printed Louvain 1515): 24 topics. Two phases: first *describe* a thing by running the topics as headings (definition, species, place, time), then, for a question such as "should a philosopher marry?", *compare* the two descriptions. Agreement gives arguments for, disagreement gives arguments against. In *De formando studio* (1484) the headings are memorized as **pairs of contraries** (virtue-vice, life-death), and the goal is to discover "something that we can positively call our own".
- **Erasmus**, *De copia* (Paris, Josse Bade, 1512; Wikipedia's "1540 Cologne" is wrong), Book II. Prepare many heads before reading widely. Take them from virtues and vices and from "what is chief in human affairs". **Arrange them by affinity and contrariety**: "quae inter se cognata sunt ultro admonent quid inde sequatur, et contrariorum eadem est memoria." Sub-divide (*Fides*: among friends, of servants to masters, toward enemies, with as many sub-heads for *perfidia*). Add heads for exempla, each with its opposite. File every fable, example, saying, metaphor under its place. **No mandated canon:** "virtutum ac vitiorum ordinem sibi quisque suo fingat arbitrio." Payoff: what you read "sits deeper in the mind", and you learn to *use* your reading. **Warning, in the founding text:** "Sunt enim qui plurima teneant, velut in mundo reposita, cum in dicendo scribendoque mire sint inopes ac nudi."
- Erasmus, *De ratione studii*: notes "should not be jotted down at haphazard". Memory rests on understanding, order and repetition: "read over and over again, test your memory vigorously." That last phrase is retrieval practice, four centuries early.
- Erasmus, *Ratio verae theologiae* (1519): the theologian should have "certain scopes, to which he may compare what he is reading". His list was moral only. Melanchthon objected.

### 3.3 Melanchthon: from reading index to dogmatics

- Romans lectures (1519) produced the *Capita* (1520, printed by students without consent) and then the *Loci communes rerum theologicarum seu hypotyposes theologicae* (Wittenberg 1521).
- **The 1521 Loci is a reading index, not a dogmatics.** Melanchthon (Preus translation, CPH 2014): "we are making an index rather than a commentary. For we are merely compiling a catalogue of topics that the reader should consult as he makes his way through divine Scripture." And: "Individual disciplines customarily have certain topics with which each discipline can be summarized. These topics serve as the scope according to which we should direct all of our studies."
- He took the method from "the orators, who recommend that we treat disciplines with common topics" (letter, April 1520), and named Erasmus and Agricola as those who "have written best" on it.
- The 1521 list: God, Unity, Trinity, Creation, Man and his powers, Sin, Fruits of sin, Punishments, Law, Promises, Renewal through Christ, Grace, Fruits of grace, Faith, Hope, Love, Predestination, Sacramental signs, Human estates, Magistrates, Bishops, Damnation, Blessedness. He declines the "majestic topics": "to know Christ is to know his benefits." Sin, Law and grace are the working core.
- Later editions (1535, 1543, 1559 *Loci praecipui theologici*) are "works of a different kind" (Christian Preus): a dogmatic order. Melanchthon's later preface: in church teaching "we seek only the order but not the demonstrative method", because the teaching comes from God's testimonies, not from demonstration. *Methodus* here means teaching order: beginning, progress, goal.
- Quirinus Breen (1947): the topical method is "a fruitful method" for research but "cannot by itself give a clue to a true summa."

### 3.4 Calvin and the Reformed: the separation rule

- Calvin, *Epistle to the Reader* (Strasbourg, 1 August 1539, kept in later editions): he has given "a summary of religion in all its parts", so in his commentaries he need not "enter into long discussions of doctrines or dilate on common places." **An explicit design rule: doctrine lives in one place, the running commentary stays lean and points to it.**
- Richard Muller ("Ordo Docendi", 1999): Calvin followed Melanchthon's topical arrangement of Romans.
- Vermigli's *Loci communes* (London 1576) were compiled after his death by Robert Masson *out of his commentaries*: loci extracted from exegesis, the reverse direction from a preset grid. Musculus, *Loci communes sacrae theologiae* (Basel, 1560 first edition unverified).

### 3.5 Lutheran orthodoxy: Chemnitz, Gerhard, Quenstedt, Hollaz

**Martin Chemnitz**, *Loci theologici*: a layered commentary on Melanchthon. He lectured on Melanchthon's Loci in Braunschweig for about 30 years (1554-1584) and never finished. Polycarp Leyser and his sons edited a pastor's lecture notes (first volume 1591). Form: Melanchthon's text, then Chemnitz's chapters such as "The Chief Controversies" and "The Correct Understanding", sometimes "Questions of Method". Theology needs "theory" (order, definitions, distinctions) and the "use of the doctrine, in repentance, fear, faith, prayer."

**Johann Gerhard**, *Loci theologici* (Jena 1610 to about 1622, nine tomes; the Exegesis on Scripture, God, Trinity and Christ is a separate 1625 supplement). Edition numbering differs across Jena/Frankfurt 1657, Cotta 1762 and Preuss 1863-1875. CPH citation keys ("C3:44" Cotta, "P1:143" Preuss, "E3.34" Exegesis) let a reference survive across editions.

- **A locus grows by rewriting.** Monthly disputations at Coburg from 1607. A disputation on the last things (1610). *Aphorismi succincti et selecti* (1611, 23 chapters). Sixty-two theses grew into two of the nine tomes. Gerhard kept disputing the published volume afterwards. **The same note rewritten at larger scale, each time under test by an opponent.**
- **The per-locus skeleton is the Aristotelian causal topics**, not "definition, proofs, testimonies, antitheses, usus" (a common model error). From the table of contents of Locus XXIX *De Morte*:
  1. Nomenclature: etymology, homonyms, synonyms, names in Scripture, church writers, pagan authors.
  2. Causes: remote and principal, then near (internal and external). Then the antithesis of those outside and inside the church.
  3. Material (subject): the whole man.
  4. Form: the definition. Then the Photinian error.
  5. End: purpose, distinct for godly and ungodly. Then against the Papists.
  6. Object: all mankind.
  7. Adjuncts and circumstances: time, number, antecedents, consequences. Errors of Epicureans, Stoics, Calvinists. Then many **"Whether...?" questions** (burial, mourning, relics, unbaptized infants).
  8. Consequences: immortality of the soul with the consensus of the Fathers, then antitheses (metempsychosis, purgatory).
- At each step: Scripture proof, patristic testimonies of consensus, antithesis labelled by opponent, *quaestiones*. Whether every locus ends with a "De usu hujus loci" chapter is unverified (one copy shows one).
- Gerhard's deep nested numbering defeated his own editors. A lesson for outline-heavy notes.
- The Jena loci (34): Scripture, interpretation of Scripture, nature of God, Trinity (three), Christ, creation and angels, providence, election, image of God, original sin, actual sin, free choice, Law, ceremonial and forensic law, Gospel, repentance, justification, good works, sacraments, circumcision and paschal lamb, Baptism, Supper, Church, ministry, magistracy, marriage, death, resurrection, judgment, end of the world, hell, eternal life.

**Quenstedt and Hollaz: the analytic order.** Quenstedt: "The chief end of man and of all Theology is God ... with the doctrine concerning Him, therefore, we properly begin, when Theology is treated after the manner of a practical discipline." Hollaz: "As Theology is a practical science, we are first of all to treat of its design [end]." Calixtus (*Epitome theologiae*, 1619) is credited with introducing the analytic method (end, then subject, then means). Quenstedt's *Theologia didactico-polemica* (Wittenberg 1691 copy verified; first edition 1685 unverified) splits each locus into a **didactic** section (theses in the order of causes) and a **polemic** section (per controversy: the true *status quaestionis*, the orthodox position, and so on).

**Two ordering principles a vault can borrow:** synthetic (a received order of topics: God, creation, sin, ... last things) and analytic (start from the end the knowledge serves, then the subject, then the means). The analytic order is the old form of "organize by the goal".

### 3.6 Quenstedt's *Ratio*: the excerpting manual

Quenstedt, *Ratio seu Methodus, Scriptores Sacros & Ecclesiasticos cum fructu legendi, excerpendi, & Locos Communes Theologicos conficiendi*. Printed with *Ethica Pastorum & Instructio Cathedralis* (Wittenberg 1708, verified; first edition with *Ethica pastorum* 1678 unverified). Digitized at the Francke-Portal in Halle, chapter by chapter. Summarized in English by Benjamin T. G. Mayes, "Loci Communes, A Theologian's Best Friend", *LOGIA* 13.3 (Holy Trinity 2004) 7-10. The user supplied this article. Copy: `~/.claude/local/research-notes/mayes-loci-communes-logia-2004.txt`.

**Rules of excerpting** (Latin checked for I and VIII-XII, the rest from Mayes):

1. **Judgment and selection** ("In excerpendo judicium adhibeat & delectum"), against Johannes Sturm's "omit nothing".
2. Excerpt only from good authors, and read **one book at a time**: "De omnibus aliquid, de toto nihil" (something from everything, nothing from the whole).
3. **Set your scope** (*scopus*) first: will you teach in a school (what level?) or serve as a minister?
4. Record what you hear, see and think. **Own thoughts go to a diary first.** Promote them to the loci later, only if they still seem important.
5. Record elegant phrasing too: openings, conclusions, transitions, ways of refuting.
6. Write continuously and uniformly.
7. **Scale the excerpt to the rarity of the book.** For a common book, four or five lines or a bare reference. For a rare book, copy more, so you need not consult it again. Mark the excerpted passage in the book with a dot.
8. **Order is the chief aid to memory** ("Princeps memoriae subsidium Ordo", quoting Drexel). Place excerpts with excerpts of the same argument.
9. **Nothing without a title and a full citation** (author, book, chapter, paragraph, page, and the **edition**, because pagination differs). Full form the first time, abbreviated after. Add a quality tag: "Hic breviter, iste copiose ... ille optime."
10. **Do not interrupt reading** for long notes. Keep a sheet (*conjectanea*) for two or three words, page and part of page. Judge later: "at first glance almost everything seems worthy of recording."
11. Write legibly and not too small, for the eyes of old age.
12. **Reread the loci often**, a page or two a day. "Ne scrinia nostra doctiora sint, quam ingenia nostra." *Scrinia* literally means book-chests.
13. Set times: devotion, reading (morning, at most an hour at a stretch), writing (two hours after lunch), repetition (before sleep).
14. **Use your excerpts.**

**Things to avoid:**

1. Reading without excerpting.
2. Underlining, folding pages, margin notes, stars, pointing hands, N.B. marks. They damage books, show ignorance of excerpting, and "do not help the memory at all."
3. Relying on book indices ("sordida pigritia"): they are incomplete, wrong, or missing.
4. **Taking quotations from other people's loci.** The context is lost, and "Tua ergo et a Te collecta tibi erunt utilissima" (your own collections are most useful to you).
5. Huge volumes filled in "tumultuous order". A Herculean effort, in vain.

**Eight ways to arrange the loci:**

1. One, two or three books.
2. Justus Lipsius: Formulas, Ornaments, Diction.
3. **Jeremias Drexel** (*Aurifodina*, Antwerp 1638, verified in the Latin): **Lemmata** (reference only: author, book, chapter, page, with "briefly / at length / best" tags), **Adversaria** (non-historical matter copied a little more fully), **Historica** (history and examples), plus a separate alphabetical index per class. No order inside the books. Advantage: one excerpt can sit under several index heads. Drawback: no locus is complete in one place.
4. Christoph Schrader: Enthymemata, Exempla, Moralia, one unalphabetized index (confusing).
5. Lucas Osiander the Elder and Leonhard Hutter: each new locus takes the next page as it is met. Alphabetical index. Full pages point to their continuation.
6. Balthasar Meisner: **Practici** (homiletical, alphabetical, short references) and **Theoretici** (controversial).
7. A double index: catechetical order (each Commandment with its virtues and contrary vices, each Creed article with its opposed heresies) plus alphabetical.
8. **Johannes Hülsemann's mixed index**, which Quenstedt followed: alphabetical at the top ("Transubstantiation" under T, not under "Eucharist"; "Pope" under P, not under "Church"), with aspects grouped under each head ("Transubstantiation, nature of; mode of; time of").

**Title rules:** short (one or two Latin words, up to five English). Neither too general ("God", "Christ", "Parents" force unplanned subtitles) nor too narrow. In capitals. **Head-word first**: "Victory is from God alone", not "From God alone comes victory." Leave space for later citations. **Subtitles accrue over time**, and the example subtitles ("Marriage, efficient cause of; material cause of; formal cause of; things adjunct to; things contrary to") are the causal topics again. Do not be over-meticulous about placement, but without the right title, no memory aid exists.

Quenstedt also appended a printed alphabetical list of about 70 pages of theological titles ("A & Ω Christus, Aaron, Aaron Christi typus, Abba, Abel...") as a starter canon. He describes social excerpting too: a *Collegium Gellianum*, where students divide the authors and pool their excerpts.

**Mayes's own hybrid (2004):** quotations, Bible study and sermon material in a paper book, bibliography in a word-processor file, one loose-leaf index for both ("0" marks an entry in the computer file), retyped every six months. Seed the index from the index of Mueller's *Christian Dogmatics*. Asterisk-prefixed capital headings make topics searchable.

### 3.7 Locke, Placcius, Harrison, Gessner

- **Locke**, *A New Method of a Common-Place-Book* (French 1686 or 1687, English 1706). A two-page index of 100 classes (first letter plus first following vowel). A class claims the next free spread **when first used**. Heads emerge from reading, no preset scheme. Head = "some important and essential Word to the matter in hand", Latin, nominative, one language. Citation records the total page count, so a passage can be found in another edition "by the Rule of Three". He used it for 25 years. Locke kept the heading discipline and dropped the shared canon.
- **Thomas Harrison's "Ark of Studies"** (manuscript 1640-41, published anonymously by Vincent Placcius, *De arte excerpendi*, 1689; edition by Alberto Cevolini, Brepols 2017): slips on hooks fixed to removable plates, one plate per heading, alphabetical. Everything visible at a glance. Slips move between heads without recopying. No guessing how much space a head needs. Groups can pool slips. Leibniz's ownership of one is unverified.
- **Conrad Gessner** (*Pandectae*, 1548): indices on rearrangeable slips, including slips cut from other books. He cut up letters he received and filed them by subject.

### 3.8 Critiques from inside and around the tradition

1. **Hoarding without use:** Erasmus and Quenstedt, quoted above. The collector's fallacy, named in 1512.
2. **Memory made lazy:** Bacon (*De augmentis* V, 1623) reports critics who say commonplacing is "prejudicial to erudition, hindering the course of reading, and rendering the memory indolent". Bacon still judges it "of great service", because "it affords matter to invention, and collects and strengthens the judgment."
3. **Preset grids that do not cut nature at its joints:** Bacon: "among all the methods and common-place books we have hitherto seen, there is not one of value; as savouring of the school rather than the world, and using rather vulgar and pedantical divisions than such as any way penetrate things."
4. **Context loss and second-hand quotation:** Quenstedt's ban. Ann Blair: notes mixing paraphrase with quotation produced inexact citation and "tralatitious" works.
5. **Copia over synthesis:** Bodin's examples obscure his argument, and his *Theatrum* contradicts itself without noticing (Blair 2004).
6. **Index-learning:** Drexel and Quenstedt against relying on indices and printed florilegia. Swift mocks "index-learning."
7. **The heading-choice problem:** Udenius (1687): "Children against parents" or "Parents against children"? Obedience, Family or Conflict? Kerger (1689): heading choice is "der Kern der Sache."
8. **Notebook physics:** space runs out under a head, headings cannot change without recopying, a locus scatters (Drexel's own admitted drawback). Slips (Placcius, Gessner) answered these. Digital tools answer them completely.
9. **Proof-texting:** the common charge that loci plus *dicta probantia* detached verses from context to serve a preset system. Muller's counter: loci "gather their topics ... as results of biblical exegesis ... and then ... assemble the loci." Melanchthon 1521 frames the loci as an index *into* Scripture. Calvin keeps loci out of commentaries. No single named modern advocate of the proof-texting thesis was found to cite.
10. **Review by rereading:** Quenstedt's daily pages are spaced, but rereading is the low-utility mode.

## 4. Tradition against modern practice

### 4.1 Where the tradition and the evidence agree

- **Judgment at intake** (Quenstedt rule 1, Drexel "It is a vice to excerpt everything", Holiday's delay, Matuschak "Most texts aren't worth detailed notes").
- **Own collection over borrowed** (Quenstedt avoid-4, Drexel "One's own notes are the best notes", the generation effect, Nielsen "write your own cards").
- **No marking in place of excerpting** (Quenstedt avoid-2 matches Dunlosky's rating of highlighting).
- **Spaced return** (Quenstedt 12, Erasmus "read over and over") matches distributed practice.
- **Collection tied to production** (Quenstedt 3 and 14, Gerhard's disputations, Meisner's Practici). The scholarly name is "studied for action" (Grafton and Jardine 1990, not read this pass). This is the tradition's strongest feature and the weakest point of most modern vaults.
- **Contraries and comparison** (Erasmus, Agricola) are elaborative interrogation in practice.

### 4.2 Where the tradition needs an upgrade

- **Rereading to retrieval.** Before rereading a locus, write its theses, definition or antitheses from memory, then check. Or make cloze cards from theses and antitheses.
- **Verbatim excerpts to excerpt plus own sentence.** Verbatim copying of a rare source is correct (rule 7), but each excerpt gets one line in the owner's words stating why it matters to this locus. That single line is the generation step.
- **One heading to multiple membership with a primary home.** Keep the forced judgment (one primary locus) and add secondary links. Digital tools remove the cost of multiple membership. They also remove the forcing function, so the primary choice must stay explicit.

### 4.3 What digital tools improve

- One excerpt in many loci without recopying (Drexel's indices, Harrison's hooks, now links and embeds).
- Backlinks make every locus, opponent and source into a dossier. A note per opponent (Photinians, Council of Trent, a modern author) collects every antithesis against them, which no paper book could do.
- Full-text search across sources, so excerpt length can shrink for searchable sources.
- Transclusion and block references keep one canonical quotation with one citation.
- Unlimited space per head. Renames propagate (when done in the app).
- Fast promotion from diary to locus.

### 4.4 What digital tools lose

- **The forced decision.** Aliases, tags and search let the owner avoid naming and placing. Naming is thinking.
- **The shared canon.** Gerhard's locus numbers meant something to every Lutheran theologian. A private tag vocabulary means nothing to anyone else.
- **The friction that selected.** Recopying by hand filtered out weak material. A deliberate promotion step must replace it.
- **The fixed interrogation checklist.** A blank note invites free association. The topics guaranteed that causes, definition, end and contraries were each considered.
- **Memorization as the goal.** The old owner was meant to *know* the loci. A modern owner is told the vault will remember for them.

### 4.5 Mapping table

| Tradition | Obsidian form | Borrow |
|---|---|---|
| Head-word-first short titles (Quenstedt), one essential word (Locke) | Note file names | Head noun first, 1 to 5 words: `Justification`, `Justification, forensic character of`, not `How we are justified` |
| Hülsemann's mixed index | Flat alphabetical concept notes, aspects as `##` sections | Top-level notes by concept name, sub-aspects as headings or as `Concept, aspect` notes. No deep folders |
| Shared canon (Melanchthon 1521, Gerhard's 34, Quenstedt's printed list) | A seed set of locus notes and an index note | Seed from a dogmatics index (Mayes: Mueller). Cite Gerhard by Jena locus and paragraph or CPH keys |
| Agricola's topics, Gerhard's causal skeleton | Locus note template | See section 5.2 |
| Agricola's compare-two-descriptions | Question notes ("Whether X?") | A question note compares two concept notes item by item |
| Erasmus's contraries | `contrary` property or a "Contraries" section | Every concept note names its opposite and its neighbours |
| Quenstedt's didactic and polemic split, Chemnitz's "Chief Controversies" | Separate sections, opponent notes | Positive exposition first, then each controversy with a one-line *status quaestionis*, linked to an opponent note |
| Calvin's separation | Pericope notes and locus notes | Pericope notes stay lean and link to loci. Doctrine lives in the locus |
| Diary first, then loci (Quenstedt 4), conjectanea (10), Holiday's delay | Daily note or inbox, then promotion | A real two-stage pipeline with a written promotion test |
| Drexel's Lemmata, Adversaria, Historica | A `type` property | `reference`, `excerpt`, `exemplum`, plus quality tags (briefly, at length, best) |
| Rarity-scaled excerpts (Quenstedt 7) | Source and excerpt notes | Rare or unsearchable sources: full quotation. Common or searchable: reference plus gist |
| Full citation with edition (Quenstedt 9), Locke's total pages | One source note per edition | Excerpts link to the source note with page or paragraph |
| Cano's sources of authority | An `authority` property | Scripture, Confessions, Fathers, scholastics, dogmaticians, moderns. Separate axis from topic |
| Meisner's Practici and Theoretici, *usus* | A "Use" section, links to sermon and lesson notes | Every locus ends with use, and links to where it was used |
| Daily rereading (Quenstedt 12) | Spaced review | Upgrade to retrieval: recall the theses, then check |
| Collegium Gellianum | Shared vault | Mark provenance per block. Quenstedt's warning about others' excerpts applies |

## 5. Patterns to recommend

These are defaults, not rules. Match the owner's existing vault first.

### 5.1 The pipeline

1. **Capture** to a daily note or inbox: two or three words, a page, a thought (*conjectanea*). Do not stop reading to write long notes.
2. **Wait.** A day to three weeks. Let the first enthusiasm pass (Quenstedt 10, Holiday).
3. **Promote** what still matters. Promotion test: "Will this change what I say or write about a locus, and can I state why in one sentence of my own?" If no, leave it in the daily note.
4. **Place** under one primary locus (forced judgment), with secondary links.
5. **Write** the one-line own-words gloss. For own ideas, write the full argument.
6. **Interrogate** the locus with the topics when it grows (causes, definition, end, contraries, antitheses).
7. **Retrieve:** periodic closed-book recall of a locus's theses and antitheses, or cards.
8. **Use:** every locus is pointed at an output (sermon, Bible class, essay, letter, disputation). Record where it was used.

### 5.2 Locus note template (adapted from Gerhard and the topics)

```markdown
---
type: locus
aliases: []
contrary: "[[...]]"
tags: [locus]
---
# Justification

## Status
One paragraph in my own words: what I hold and why. Rewrite as it grows.

## Terms
Names in Scripture, in the Fathers, in the Confessions. Homonyms.

## Causes
Efficient, impelling, instrumental.

## Definition (form)

## End

## Antitheses
### Against [[Council of Trent]]
Status quaestionis: one line.

## Quaestiones
- Whether ...?

## Testimonies
- ![[Augustine, De spiritu et littera#^c9]]

## Use
Comfort, warning, prayer. Links to sermons and lessons where used.
```

Keep the **Status** paragraph at the top and in the owner's words. It is the generation step and the retrieval target. The causal headings are a checklist, not an obligation. Leave a heading empty rather than fill it with filler, and drop the ones a locus does not need. Do not over-nest. Gerhard's nested numbering defeated his editors.

### 5.3 Other note types

- **Source note** (one per edition): full citation, edition, citation keys (CPH C/P/E keys for Gerhard), `authority` property.
- **Excerpt note or block**: the quotation, page or paragraph, link to the source note, one own-words line on why it matters, primary locus link.
- **Exemplum note** (Drexel's Historica): a story or historical case, linked to the loci it illustrates.
- **Pericope note** (exegesis): lean, linked to loci, no doctrinal digressions (Calvin's rule).
- **Opponent note**: one per person, school or council. Backlinks collect every antithesis.
- **Question note** ("Whether X?"): compares two concept notes, states the answer and the reasons.
- **Index note**: an alphabetical list of loci with aspects (Hülsemann), not a link dump. Each entry gets a one-line description or a thesis.

### 5.4 MOCs that are not link dumps

An MOC earns its place when each link has a sentence: a claim, an order, or the question it answers. Luhmann's best hubs listed entry points into argument sequences. A list of 60 alphabetical links with no text is an index (useful, but name it an index and do not mistake it for thinking).

## 6. Schools of thought

Do not reconcile these. Each camp sees a real failure mode. State both, and say when each fits.

### 6.1 Topical order against fixed position and emergent structure

- **Topical (loci) camp:** Erasmus, Melanchthon, Drexel, Quenstedt, Harrison and Placcius's ark, Moss's account of the shared grid structuring thought. Argument: order is the chief aid to memory. A shared grid makes knowledge citable and teachable. Organizing by principle is how experts organize. A topic grid exposes gaps.
- **Fixed-position and emergent camp:** Luhmann ("decide against the systematic ordering ... choose instead a firm fixed place", a content system "would bind us to a certain order for decades in advance"), Matuschak ("Let structure emerge organically"), Ahrens, Locke (heads on first use). Argument: a preset grid biases what you see (Bacon's critique) and forecloses surprise.
- **Archival complication:** Luhmann's top level was topical and came from a book outline. Locke kept heading discipline while dropping the preset canon.
- **When each fits:** a mature field with a received structure the owner must master and teach (Lutheran dogmatics) favours a topical canon. Open research where the categories themselves are in question favours emergence.

### 6.2 Shared canon against personal heads

- **Canon:** Melanchthon ("Individual disciplines customarily have certain topics"), Quenstedt's printed title list, Mayes ("seed from a dogmatics index"), Gerhard's numbered loci.
- **Personal:** Erasmus ("sibi quisque suo fingat arbitrio"), Drexel ("write yourself other rules ... dummodo excerpas"), Locke, Cevolini's account of heads becoming idiosyncratic.

### 6.3 Aid to thought against forgetting machine

- **Aid:** Erasmus, Drexel, Quenstedt, Bacon (with reservations), Darnton ("segmental reading compelled its practitioners to read actively"). Notes strengthen memory and must be reread.
- **Crutch:** Bacon's critics ("rendering the memory indolent"), Sorel, Swift.
- **Relief, as design:** Blair and Yeo trace a shift from memory aid to memory relief. Cevolini calls the ark a *Vergessensmaschine*, a machine for forgetting safely. BASB is the modern form ("you won't have to worry about memorizing it").
- **Learning science** sides with "aid" on mechanism, but a reference store has real value for material nobody needs to know by heart.

### 6.4 Atomic against long-form

- **Atomic:** Matuschak ("only about one thing"), Tietze (principle of atomicity, 2013), Nielsen (atomic cards). Argument: atoms recombine, link precisely, and can be reused across projects.
- **Long-form:** Sascha Fast's 2025 revision of the atomicity principle: requiring atomicity on entry "nudges us to underdeveloped notes". Atomicity is an outcome, not an entry rule. Matuschak himself: too much fragmentation fragments the link network. Luhmann's cards held arguments. Gerhard's loci are long, argued wholes.
- **When each fits:** a claim, an excerpt, a definition is atomic. A locus is a long-form argument that should read top to bottom.

### 6.5 Folgezettel against pure links

- **Folgezettel:** Daniel Lüdecke ("Folgezettel provide context, links don't"), Scott Scheper (Antinet: analog, numeric-alpha, tree, index), Bob Doto (position not verified).
- **Links:** Sascha Fast ("Links provide rich context, Folgezettel can't, by design"), Christian Tietze.
- Schmidt's footnote 12 (numbers did not encode relations) supports the link camp. The physical sequence still gave reading context, which supports Lüdecke in part.

### 6.6 Capture everything against capture sparingly

- **Everything:** Forte (capture what resonates, distill later, opportunistically).
- **Sparingly:** Tietze, Matuschak, Kidd, Holiday's delay, Quenstedt rules 1 and 2, Drexel. Erasmus, Quenstedt and Drexel make this the oldest position in the debate.

### 6.7 Organize by actionability against by subject

- **Actionability:** Forte's PARA, the analytic method of Calixtus and Quenstedt (order by the end served), Ango's categories for life admin.
- **Subject:** loci communes, Luhmann's topical top level, Chi's expert organization by principle.
- These are less opposed than they look. The analytic method orders a subject by its end. PARA orders work by its deadline.

### 6.8 Digital against analog

- **Analog:** Scheper ("a compromised version"), Holiday ("too easy"), Greene. Friction selects.
- **Digital:** Fast, Tietze, Ango. Multiple membership, search, backlinks.
- **Evidence:** the handwriting advantage is small and contested. Schmidt notes analog lookup costs limited Luhmann's own box.

### 6.9 AI in the note pipeline

- **Against:** the generation-effect literature, Bastani 2025, Kosmyna 2025 (preprint), Lamport via Graham ("If you're thinking without writing, you only think you're thinking"), Ango (declines LLM maintenance).
- **For** (no named, evidence-citing PKM advocate was found, so this is a constructed position): AI triage of the many texts not worth deep notes, AI-generated retrieval questions where the owner still writes the answers, guarded AI tutoring (Bastani's guarded tutor did not harm exam results), and mechanical vault maintenance that involves no thinking (link repair, property cleanup).
- **Line the evidence supports:** AI may do the clerical work and ask the questions. The owner must do the generating and the retrieving. An AI summary written into a note as if it were the owner's own words is the anti-pattern.

### 6.10 Is the archive the point?

- **Archive:** Forte (second brain), Luhmann (a communication partner that surprises), Cevolini's forgetting machine.
- **Act of writing:** Kidd, Matuschak, Paul Graham ("Half the ideas that end up in an essay will be ones you thought of while you were writing it"), Quenstedt's "book more educated than the mind".

## 7. Anti-pattern catalog

| Pattern | Trigger | Consequence | Fix |
|---|---|---|---|
| Collector's fallacy | Clipping relieves the fear of losing access | Inbox and Resources grow faster than own writing. 44% of note-keepers rarely look back (Kidd) | Promotion test, time-boxed read-then-process cycles, delete or archive unpromoted captures |
| Quote-dump literature notes | Progressive summarization stops at layers 1-3, highlight auto-import | Vault cannot answer a question in the owner's words | One own-words line per excerpt, a Status paragraph per locus |
| Borrowed loci | Copying someone else's excerpts or AI summaries | Context lost, nothing generated (Quenstedt avoid-4) | Collect from the source, mark provenance |
| Book more educated than the mind | Notes never reviewed, or reviewed by rereading | Fluency without recall | Retrieval review: recall theses before reading |
| No output | Notes feed no sermon, lesson, essay | No feedback, no improvement | Every locus names its use. Track where notes were used |
| Link-dump MOC | MOC built to relieve overload | A shallow hub with no claims | One sentence per link, or call it an index |
| Tag sprawl | Tags used instead of links | 200-note tag pages, synonym drift | Controlled vocabulary note, links for relations |
| Premature taxonomy | Deep folders before content exists | Misfiled multi-home notes, "which box to open" | Flat concept notes, structure on the squeeze point |
| Vague or sentence titles | "God", "Thoughts on how we are saved" | Unplanned subtitles, unfindable notes | Head-word first, 1-5 words, not too general |
| Atomicity fetish | Atomicity as an entry rule | One-sentence notes, fragmented network | Atomicity as an outcome. Loci stay long |
| Uninterrogated locus | Free-association note on a doctrine | Missing causes, definition, antitheses | Run the topics checklist |
| Exposition mixed with controversy | Antitheses scattered through the text | Positive teaching unclear, opponents unfindable | Didactic then polemic sections, opponent notes |
| Doctrine in exegesis notes | Digressions in pericope notes | Doctrine duplicated and drifting | Calvin's rule: lean pericope notes link to loci |
| Lost provenance | Excerpt without edition and page | Unverifiable, misattributed quotations | Source note per edition, page on every excerpt |
| Topic and authority merged | One tag scheme for both | Cannot ask "what do the Fathers say on X?" | Separate `authority` property |
| System over-engineering | Tuning plugins and templates | Many meta-notes, little writing (Nielsen's "programmer's efficiency disease") | Measure output, freeze the system |
| Orphan and black-hole notes | Filed without a link at write time | Never seen again (Luhmann's own box) | Link to a locus at write time |
| Browsing without a question | Graph or random wandering | Lost time (Schmidt) | Enter with a question |
| Hypothetical-future cards | Cards for "might need" | Cold, abandoned decks (Nielsen) | Cards from active study and use |
| Fake statistics | "Studies show Zettelkasten improves retention 34%" | False confidence | Say no outcome study exists |

## 8. Authorities

**Primary and archival:**

- Niklas Luhmann, 1981 essay (Kuehn translation): fixed place, branching, register, surprise.
- Johannes F.K. Schmidt (Bielefeld), *Sociologica* 2018 and *Forgetting Machines* 2016: what the box actually was.
- Erasmus, *De copia* (1512, CWE 24 trans. Knott), *De ratione studii*.
- Agricola, *De inventione dialectica* (Mundt edition 1992), *De formando studio*.
- Melanchthon, *Commonplaces: Loci Communes 1521*, trans. Christian Preus (CPH 2014), with notes.
- Chemnitz, *Loci theologici*, trans. J. A. O. Preus (CPH).
- Gerhard, *Theological Commonplaces* (CPH series, Mayes general editor). Locus *On Death* (2023) for the causal skeleton.
- Quenstedt, *Ratio* (Francke-Portal, Halle, 1708 printing). Mayes, *LOGIA* 13.3 (2004), the user's copy.
- Drexel, *Aurifodina* (1638), the three-class method.
- Locke, *A New Method of a Common-Place-Book*.
- Heinrich Schmid, *Doctrinal Theology* (1899), quick primary quotations from Gerhard, Quenstedt, Hollaz.
- Calvin, *Institutes*, Epistle to the Reader (1539).
- Bacon, *De augmentis* V (1623), the contemporary critique.

**Historians:**

- Ann Blair, "Reading Strategies for Coping with Information Overload" (*JHI* 2003), "Note Taking as an Art of Transmission" (*Critical Inquiry* 2004), *Too Much to Know* (2010): storing, sorting, summarizing, selecting. Memory aid to memory relief.
- Ann Moss, *Printed Commonplace-Books and the Structuring of Renaissance Thought* (1996): the shared grid structured thought, and its decline.
- Alberto Cevolini: Harrison's Ark, the forgetting machine, heading choice.
- Marc van der Poel (2016): the clean taxonomy of the senses of locus.
- Peter Mack, *Renaissance Argument* (1993): Agricola and Melanchthon.
- Richard Muller: the loci as exegetical harvest, against central-dogma readings.
- Robert Preus, *The Theology of Post-Reformation Lutheranism*: Lutheran method.
- Chris Aldrich: the long lineage of slip-based commonplacing.
- Richard Yeo, *Notebooks, English Virtuosi, and Early Modern Science* (2014).

**Modern practitioners:**

- Sascha Fast and Christian Tietze (zettelkasten.de): collector's fallacy, atomicity (revised 2025), hubs, the Folgezettel debate archive.
- Andy Matuschak: evergreen notes and the most honest critique of PKM culture.
- Michael Nielsen: spaced repetition for understanding.
- Sönke Ahrens: the popular Zettelkasten text, with ambiguous terms.
- Tiago Forte: PARA, actionability, discoverability. Weak on learning by his own stated goals.
- Nick Milo: MOCs and navigation.
- Steph Ango: Obsidian-native conventions, file over app.
- Johnny Noble: bounded filing for admin.
- Ryan Holiday and Robert Greene: card-based writing for quote-driven books.
- Daniel Lüdecke, Scott Scheper: the pro-Folgezettel and analog cases.

**Learning science:**

- Dunlosky, Rawson, Marsh, Nathan & Willingham (2013): the canonical utility ratings.
- Roediger & Karpicke (2006), Karpicke & Blunt (2011): retrieval practice and backwards intuitions.
- McCurdy et al. (2020): generation and constraint.
- Alison Kidd (1994): whether knowledge workers reuse notes.
- Macnamara & Hambrick: limits of deliberate practice. Chi, Feltovich & Glaser (1981): expert organization.
- Graham, Kiuhara & MacKay (2020): writing to learn.
- Bastani et al. (2025), Kosmyna et al. (2025), Lee et al. (CHI 2025): early AI-offloading evidence.

## 9. Severity rubric

- **Blocker:** a practice that destroys the owner's own work or its provenance: replacing own-words notes with AI or copied text without marking, mass deletion of notes judged "unused", stripping citations or editions from excerpts. A recommended restructure that would orphan most of the vault.
- **Major:** a structure that guarantees the collector's fallacy (capture with no promotion step), review by rereading only for material the owner must know, a heading scheme that forces most notes into the wrong place, merging topic and authority, notes with no output loop where the owner has a real output (preaching, teaching).
- **Minor:** vague or sentence-shaped titles, a link-dump MOC, tag synonyms, a locus missing its antitheses or its Status paragraph, doctrine duplicated in pericope notes.
- **Nit:** title capitalization, ordering of template sections, a missing quality tag.
- **Insight:** a historical precedent that fits the owner's problem (Hülsemann's mixed index for a tag-versus-folder question, Drexel's three classes for note types, Calvin's separation rule for exegesis notes), or a cheap retrieval upgrade to an existing review habit.

---

**Source research:** `~/.claude/local/research-notes/pkm-methods.md` (modern methods and learning science), `~/.claude/local/research-notes/loci-communes.md` and `loci-communes-summary.md` (tradition, with Latin and URLs), `~/.claude/local/research-notes/mayes-loci-communes-logia-2004.txt` (the user's Mayes article). All 2026-11-30.

## Changelog

- 2026-11-30: Created. Verified: Schmidt 2018, Luhmann 1981 translation, Matuschak notes, Forte PARA and progressive summarization, Ango vault page, Karpicke & Blunt 2011, McCurdy 2020, Kidd 1994, Erasmus *De copia* Latin, Melanchthon 1521 (Preus), Gerhard *De Morte* table of contents, Quenstedt *Ratio* Latin rules I and VIII-XII, Drexel *Aurifodina* Latin, Locke, Placcius. Unverified: Quenstedt *Ratio* first edition date, Gerhard *usus* chapters, Moss's decline argument, several effect sizes marked inline.
