---
paths:
  - "__agent_only_never_match_at_startup__/**"
last-verified: 2026-11-30
---

# Obsidian: the vault as a database that a running app indexes

**Thesis.** An Obsidian vault is a folder of plain files. The vault also acts as a database whose index lives in the running app, not in the files. Every link, embed, Bases filter, Canvas node and backlink is a reference by name or path. The app keeps those references consistent only for changes that go through the app. An agent that edits files on disk works behind the app's back. Most agent damage to a vault comes from that gap: a rename that breaks forty links, a property written with the wrong type, YAML that the app rewrites on the next save, or a template that runs code in a file the agent created.

**Operational question:** "After this edit, does every reference in the vault still resolve, does every property still have the type the vault expects, and will the app or a plugin silently rewrite or execute what I wrote?"

**Empirical priority** (what bites most often, highest first):

1. Renames and moves done outside the app, which break inbound links.
2. Property type drift: a string where the vault uses a list, `"5"` where it uses a number, deprecated singular keys.
3. YAML syntax traps: unquoted `[[links]]` in frontmatter, `#` in YAML, comments that the app deletes.
4. Obsidian-only syntax used wrong: block ids on structured blocks, unclosed `%%`, unescaped `|` in tables, links to aliases.
5. Plugins that rewrite or execute files: Templater, Linter, `processFrontMatter` users.
6. Edits to a note that is open in the app, and a stale metadata cache after bulk edits.
7. Portability and lock-in: Dataview inline fields and queries that nothing else reads.
8. Sync and filename hazards across operating systems.

This file covers the tool. Method questions (atomic notes against topic notes, PARA against loci, what to capture, how to learn from notes) belong to `~/.claude/rules/pkm-methods.md`.

## Volatile surface

`last-verified` (see frontmatter, do not restate the date here). These rot. The rest of this file is comparatively durable.

| Claim class | Rots | Re-verify at |
|---|---|---|
| Current app version and feature list | Monthly | https://github.com/obsidianmd/obsidian-releases/releases, https://obsidian.md/changelog/ |
| Obsidian CLI commands and traps | Months (CLI shipped 2026-02) | https://help.obsidian.md/cli, `obsidian-cli/SKILL.md` in github.com/obsidianmd/obsidian-skills |
| Bases syntax, views, functions | Months | `en/Bases/*.md` in github.com/obsidianmd/obsidian-help (`gh api`) |
| Plugin maintenance status | 3 to 6 months | `gh api repos/OWNER/REPO/releases/latest` |
| MCP servers for Obsidian | Monthly | GitHub repos listed below |
| Local REST API breaking changes | Next major release | github.com/coddingtonbear/obsidian-local-rest-api releases |
| Obsidian Headless (open beta) | Fast | https://help.obsidian.md/headless |
| YAML round-trip behavior | Slow ("no plans" to change) | forum thread 104006 |
| Sync conflict and illegal-name rules | Slow | Help: "Troubleshoot Obsidian Sync" |
| Obsidian-flavored Markdown core syntax | Slow | Help: "Obsidian Flavored Markdown", "Basic formatting syntax" |

## 1. State of the app

**VOLATILE** (2026-11-30). Current desktop version is 1.15.1 (2026-11-12). Changes that matter to an agent:

| Version | Date | Change |
|---|---|---|
| 1.4 | 2023 | Properties UI. Singular `tag`, `alias`, `cssclass` deprecated. |
| 1.9.10 | 2025-08-18 | **Bases** public (`.base` files). **Singular keys removed:** `tags`, `aliases`, `cssclasses` must be lists. Text values no longer recognized. Sync conflict setting (merge or conflict file). Global search capped at 100,000 results. |
| 1.10.3 | 2025-11-11 | Bases group-by, summaries, List view, Maps plugin. Properties core plugin on by default. Vault-wide property delete. |
| 1.11.4 | 2026-01-12 | Links inside properties auto-update on in-app rename. Markdown links work in text and list properties. |
| 1.12.4 | 2026-02-27 | **Obsidian CLI.** Optional delete-attachments-with-note setting. Canvas backlinks in Backlinks and Graph. |
| 1.13.4 | 2026-07-30 | Comments need exactly two `%`. Note composer extract rewrites links relative to new note. **`obsidian://` URIs show a confirmation dialog** (allow list). |
| 1.14.4 | 2026-10-05 | Bases Kanban view. **Highlight colors.** MathJax 4.1.3. Open single files from outside the vault. |
| 1.15.0 | 2026-11-02 | Mermaid renders through "Pele" (Mermaid 12.1 syntax), no longer bundled. URI and CLI append or prepend **under a heading**. |

A general model's memory of Obsidian predates Bases, the CLI, typed property enforcement and the singular-key removal. Do not trust recollection on those four.

## 2. Obsidian-flavored Markdown: exact syntax

Obsidian reads CommonMark, GitHub Flavored Markdown (GFM) and LaTeX math, plus its own extensions. Markdown inside an HTML element does not render: `<div>**x**</div>` stays literal.

### Links

- Wikilink: `[[Note]]`, `[[Folder/Note]]`. Paths start at the vault root and use `/` on every OS. Non-Markdown files need the extension: `[[Figure 1.png]]`.
- Markdown link: `[text](Folder/Note%20name.md)`. The destination must be URL-encoded.
- Display text: `[[Note|Shown text]]`.
- Heading: `[[Note#Heading]]`. Nested chain: `[[Note#H1#H2]]`. Same note: `[[#Heading]]`.
- Block: `[[Note#^id]]`. Block ids use only `A-Z a-z 0-9 -`.
- Characters that break a link target: `# | ^ : %% [[ ]]`. Keep them out of file names.
- **Aliases do not resolve.** `aliases: [AI]` lets the link picker find the note. A typed `[[AI]]` stays unresolved. Write `[[Artificial Intelligence|AI]]`.
- Link resolution ignores case (forum report, not verified in docs).
- **Duplicate base names** make `[[Name]]` ambiguous. With "Shortest path when possible", Obsidian adds a folder path only where it needs one. A later file with the same name changes which note an old bare link means. Avoid duplicate base names in the vault.
- In a table, escape the alias pipe: `[[Note\|Alias]]`. An unescaped pipe splits the column.

### Block references

- Paragraph: put ` ^id` at the end of the last line.
- List, quote, callout or table: put `^id` on its own line after the block, with a blank line before and after.
- A single list item can carry `^id` at the end of its own line.
- You cannot link to part of a quote, callout or table. Only the whole block.
- Block references work only in Obsidian. Other Markdown tools show `^id` as text.

### Embeds

- `![[Note]]`, `![[Note#Heading]]`, `![[Note#^id]]`.
- Images: `![[img.png|640x480]]` or width only `![[img.png|100]]`. External: `![250](https://...)`.
- PDF: `![[Doc.pdf#page=3]]`, `![[Doc.pdf#height=400]]`.
- Bases: `![[file.base]]` or a fenced ```` ```base ```` block.

### Callouts

- `> [!type] Optional title`. Append `+` (expanded) or `-` (collapsed) to the type: `> [!faq]- Question`.
- Nest with `> > [!todo]`.
- Built-in types (aliases in parentheses): note, info, todo, bug, example, abstract (summary, tldr), tip (hint, important), success (check, done), question (help, faq), warning (caution, attention), failure (fail, missing), danger (error), quote (cite).
- A custom type needs a CSS snippet targeting `.callout[data-callout="name"]`. Without the snippet, it renders as `note`.

### Tags

- Allowed: letters in any script, digits, `_`, `-`, `/` for nesting.
- **At least one non-digit:** `#1984` is not a tag. `#y1984` is.
- A space ends a tag: `#my tag` is the tag `#my` followed by the word "tag".
- Case-insensitive. The Tags view shows the first casing it found.
- `tag:a` search and `file.hasTag("a")` both match `#a/b`.
- In YAML, `tags` is a list with no `#`. A `#` in YAML starts a comment and deletes the value.

### Comments, highlights, footnotes, math, diagrams

- Comment: `%%inline%%`, or a block from a line starting `%%` to the next `%%`. **An unclosed block comment hides the rest of the note in Reading view.** Since 1.13 the marker is exactly two `%`.
- Use `<!-- -->` when the comment must survive in other tools.
- Highlight: `==text==`. **VOLATILE** (1.14+): a color emoji right after the opening `==` sets the color (red, orange, yellow, green, blue, purple circles). Other tools show the emoji as text.
- Footnotes: `[^1]` and `[^1]: text`. Named footnotes render as numbers. Inline `^[text]` renders only in Reading view.
- Math: `$inline$`, `$$block$$` (MathJax 4.1.3 since 1.14).
- Mermaid: fenced ```` ```mermaid ````. Make nodes into links with `class A,B internal-link;`.
- Tasks: `- [ ]`, `- [x]`.

## 3. Properties (frontmatter)

**Types:** Text, List, Number, Checkbox, Date (`2026-11-30`), Date & time (`2026-11-30T10:30:00`), Tags (only `tags`).

**The type is vault-global per property name.** All properties named `rating` share one type. Explicitly set types live in `.obsidian/types.json` (a list appears as `"multitext"`). That file holds only types someone set by hand. The app infers the rest.

Rules for writing frontmatter:

- `tags`, `aliases`, `cssclasses` are always lists. Never write the singular keys `tag`, `alias`, `cssclass`. The app ignores them since 1.9.
- **Quote links:** `source: "[[Book]]"`. An unquoted `[[Book]]` parses as a nested YAML list.
- List of links:

  ```yaml
  related:
    - "[[Justification]]"
    - "[[Faith]]"
  ```

- Write block-style lists from the start. The app converts flow lists (`[a, b]`) to block lists on its next save, and that makes a noisy diff.
- **Never store meaning in YAML comments.** The app parses YAML into an object and writes it back. Comments, quoting choices and indentation are lost on the next UI edit or `processFrontMatter` call. Forum staff and regulars said "no plans for changing this" (2025-08-13).
- Number is a literal. `"5"` is text. Check the vault's existing type before you write.
- Dates use ISO `YYYY-MM-DD`. Other formats become text and break Bases date math.
- The properties UI does not support nested objects or Markdown inside a value. A `#hashtag` inside a text property does not create a tag.
- JSON frontmatter is accepted on read and saved back as YAML.
- An empty checkbox is "indeterminate". Bases sorts it with `false`.

Before a bulk frontmatter edit, read the types: `obsidian properties format=json` (CLI) or `.obsidian/types.json`, plus a sample of notes.

## 4. Bases

**VOLATILE**, months. Re-check the help repo before writing a `.base` file.

- A `.base` file is YAML with top-level keys `filters`, `formulas`, `properties`, `summaries`, `views`.
- **No `from` clause.** A base starts with every file in the vault. Filters narrow it. A base with no filter lists everything.
- A filter is a string expression or a recursive `and` / `or` / `not` object. Global and view filters combine with AND.
- View keys: `type` (table, cards, list, map, kanban), `name`, `limit`, `groupBy {property, direction}`, `groupOrder`, `filters`, `order`, `summaries`.
- Namespaces: `note.x` or bare `x` reads frontmatter. `file.*` gives name, path, folder, ext, size, ctime, mtime, tags, links, embeds, backlinks, properties. `formula.x` reads a formula. `this` is the base file, the embedding note, or the active file, by context.
- Formulas are YAML strings. Text literals need nested quotes: `'if(price, price.toFixed(2) + " dollars")'`.
- Date arithmetic: `date + "1M"`. Duration units `y M d w h m s`.
- `file.backlinks` and `file.properties` are expensive and do not refresh on vault changes.
- **Bases reads frontmatter only.** Dataview inline fields (`key:: value`), list-item and task-level metadata are invisible to Bases. A Dataview-to-Bases migration must first move inline fields into frontmatter.
- Bases filters such as `file.inFolder("X")` and `file.hasLink("X")` hold names and paths. A rename does not rewrite them.

## 5. Canvas (JSON Canvas 1.0)

Spec: https://jsoncanvas.org/spec/1.0/ (2024-03-11, open format).

- Top level `{ "nodes": [], "edges": [] }`. Array order is z-order.
- Every node needs `id`, `type` (text, file, link, group) and integer `x`, `y`, `width`, `height`. `color` optional: hex or presets `"1"` to `"6"`.
- text node: `text`. file node: `file` (vault path) plus optional `subpath` starting `#`. link node: `url`. group: `label`, `background`, `backgroundStyle` (cover, ratio, repeat).
- Edge: `id`, `fromNode`, `toNode`, optional `fromSide`/`toSide` (top, right, bottom, left), `fromEnd` (default none), `toEnd` (default arrow), `color`, `label`.
- File nodes store full paths. An outside rename breaks them. Sync merges `.canvas` by last-write-wins, not by diff.

## 6. Safe editing by an agent

### What the app does with outside edits

- The app watches the folder and re-reads changed files. Its metadata cache (IndexedDB) can drift. Fix: Settings, Files and links, Rebuild vault cache.
- **A rename or move outside the app does not update links.** The app sees a delete and a create. "Automatically update internal links" covers only in-app renames. This is the single most damaging fact for agents.

### Rules

1. **Structural changes go through the app.** Rename, move, merge and delete with the Obsidian CLI (`obsidian rename`, `obsidian move`, `obsidian delete`), Note composer, or another in-app path. Never `mv` or `rm` on a note.
   - The CLI needs the desktop app running and installer 1.12.7+. On Linux the binary is `~/.local/bin/obsidian`. A sandboxed shell can block its socket.
   - When "Automatically update internal links" is off, `rename` opens a dialog and waits for a person.
   - When no in-app path exists, rewrite every inbound reference yourself: body wikilinks and Markdown links, embeds, frontmatter links, Canvas file nodes, Bases filters. Then run `obsidian unresolved` to check.
2. **Do not trust the CLI exit status.** It exits 0 on failure. Read the output.
3. **CLI `content=` mangles backslashes.** It turns `\n` and `\t` into newline and tab with no escape, so `\theta` and `C:\notes` break. For content with backslashes or longer than about 4 KB, write the file directly.
4. CLI argument traps: `vault=` comes first. `--json` and `--copy` come after the command. A dot in a name reads as an extension, so pass `name="v1.2 notes.md"`. The npm package named `obsidian-cli` is unrelated. Do not install it.
5. **Keep property types consistent.** Read the type before writing. Never introduce a second type for an existing property name.
6. **Avoid writing to a note the user has open.** Reports (2026, no staff confirmation) show stale views, automatic merges ("modified externally, merging changes automatically"), and on 1.15.1 a body hidden under folded frontmatter after one save changed both. Write whole files atomically. When the app runs, prefer CLI `append`/`prepend` (heading-targeted since 1.15) or the Local REST API with `If-Match`.
7. **Templater can execute agent-written files.** With "Trigger Templater on new file creation" on, Templater runs on any new file the app sees, including files a script creates, and executes `<% %>` commands in it. Folder templates can also inject content. Never write literal `<% ... %>` outside the templates folder. Check Templater settings before creating files in folders with folder templates.
8. **Know which plugins rewrite files.** Read `.obsidian/community-plugins.json` before a bulk edit. Linter rewrites on save. Any plugin using `processFrontMatter` reformats YAML.
9. **Do not edit `.obsidian/` while the app runs.** The app rewrites its own JSON. Add `workspace.json` and `workspaces.json` to `.gitignore`.
10. **The cache lags.** After a bulk edit, backlinks, Bases results and the graph can be stale. The Local REST API docs say there is no signal for "indexing finished". Rebuild the cache after large outside changes, and do not verify a bulk edit by querying Bases a second later.
11. **`obsidian://` URIs ask for confirmation since 1.13**, unless the action is on the allow list. Do not plan unattended URI automation.
12. **Delete to trash.** CLI `delete` uses trash by default. Never pass `permanent` without an explicit request. A 1.12+ setting can also delete the note's attachments.
13. **No vault inside a vault.** Links do not update correctly across them.
14. **Back up before vault-wide operations.** The vault is often under git. If it is not, copy the folder first. Format converter and Properties-view vault-wide edits have no undo.

### Agent access paths

**VOLATILE**, months.

| Path | Status (2026-11-30) | Updates links on move? |
|---|---|---|
| Obsidian CLI (official) | Since 1.12.4. Useful: `unresolved`, `orphans`, `deadends`, `backlinks`, `properties`, `property:set type=...`, `base:query format=json`, `tags counts`, `diff`, `history` | Yes, if the vault setting is on |
| Local REST API (coddingtonbear) | v5.6.0 (2026-11-27). Built-in MCP server. `If-Match` ETag writes since 5.5.0. PATCH by heading, block or frontmatter key. **5.6.0 fixed a path traversal hole** (GHSA-h363-vqpq-479g). 6.0 removes the header-based PATCH form | Not verified |
| Direct-filesystem MCP servers (bitbonsai/mcpvault, StevenStavrakis/obsidian-mcp) | Active | No. Same hazard as `mv` |
| In-app MCP (aaronsb/obsidian-mcp-plugin), cyanheads/obsidian-mcp-server | Active | Not verified |
| MarkusPfundstein/mcp-obsidian | No releases, uses Local REST API | Not verified |
| jacksteamdev/obsidian-mcp-tools | Archived | n/a |
| Obsidian Headless (`ob sync`) | Open beta. Never run alongside desktop Sync on one device | n/a |
| obsidianmd/obsidian-skills | Official agent skills (v1.2.3, 2026-11-25): obsidian-markdown, obsidian-cli, bases, json-canvas | Guidance only |

## 7. Core and community plugins

### Core plugins that matter to note methods

- **Daily notes:** default name `YYYY-MM-DD` (Moment.js format). `/` in the format makes folders.
- **Templates:** `{{title}}`, `{{date}}`, `{{time}}`, `{{date:FORMAT}}`. Inserting a template merges its properties into the note.
- **Unique note creator:** Zettelkasten-style names `YYYYMMDDHHmm`. On a clash, takes the next free minute.
- **Note composer:** merge updates links. Extract rewrites links relative to the new note (1.13+). This is the in-app way to split a long note into atomic notes.
- **Properties view:** rename or delete a property across the vault.
- **Format converter:** migrates deprecated syntax vault-wide. Back up first.
- Bookmarks, Outline, Backlinks, Outgoing links, Graph, Workspaces, File recovery, Bases, Canvas, Slides, Footnotes view.
- **File recovery snapshots live in global settings** (`~/.config/obsidian/` on Linux), outside the vault, unsynced. They are not a backup of another device.

### Community plugins

**VOLATILE** (2026-11-30). Re-check with `gh api repos/OWNER/REPO/releases/latest`.

| Plugin | Last release | Status and caveat |
|---|---|---|
| Dataview | 0.5.70 (2025-04-07) | Dormant: last commit 2025-04, 672 open issues. No official maintenance-mode statement found. |
| Datacore | 0.1.29 (2026-03-23) | Work in progress. Does not run Dataview Query Language (DQL). |
| Templater | 2.27.0 (2026-11-09) | Active. Executes code; see safe-editing rule 7. |
| QuickAdd | 2.33.3 (2026-11-17) | Active. |
| Excalidraw | 2.29.4 (2026-11-22) | Active. |
| Spaced Repetition | 1.15.4 (2026-06-14) | Active. |
| Omnisearch | 1.32.0 (2026-10-24) | Active. |
| Smart Connections | 4.7.2 (2026-08-06) | Active. Embedding-based related notes. |
| Zotero Integration | 3.2.1 (2024-08-11) | Slow. Now under obsidian-community. |
| Citation Extended | 0.7.6 (2026-11-27) | Active, small. |
| Citations (hans) | 0.4.5 (2022-09-24) | Stale. |
| Folder notes | 1.8.27 (2026-11-28) | Active. |
| Breadcrumbs | 4.23.0 (2026-11-20) | Active. Uses `up::` style fields. |
| Strange New Worlds | 2.3.7 (2026-04-04) | Active. Shows reference counts. |
| Linter | 1.35.0 (2026-10-31) | Active. Rewrites files on save. |
| Tasks | 8.7.0 (2026-11-25) | Active. Emoji metadata is plugin-only. |
| Periodic Notes | 1.0.0-beta.3 (2022-04-14) | Stale. |
| Juggl | 1.5.0 (2023-11-10) | Stale. |
| Longform | 2.1.0 (2025-03-19) | Slow releases. |
| Copilot | 4.1.0 (2026-11-21) | Active. |
| obsidian-git | 2.44.0 (2026-11-23) | Active. Mobile "highly unstable". Snap unsupported, Flatpak not recommended. |
| External Rename Handler, Advanced Rename and Delete Handler (mnaoumov) | 4.1.4, 3.5.2 (2026-11) | Active, desktop only. Repairs links after outside renames. |

**Plugin trust.** Obsidian states it "cannot reliably restrict plugins to specific permissions". Restricted mode is on by default. The community directory (community.obsidian.md) shows a Scorecard per plugin, and many listings say "not manually reviewed by Obsidian staff". A community plugin has full vault read and write, and often network access. Recommending one is a supply-chain decision.

## 8. Portability and lock-in

**"File over app"** (Steph Ango, 2023-07-01, https://stephango.com/file-over-app): "Apps are ephemeral, but your files have a chance to last."

Obsidian-only syntax (the help docs name links, comments and highlights explicitly):

- wikilinks and `![[embeds]]`, block references `^id`, `%%` comments, `==` highlights and highlight colors, callouts (GitHub alerts use a different syntax), alias resolution, `.base` files, Mermaid `internal-link` classes.
- `.canvas` is Obsidian-originated but an open spec.

Plugin lock-in, worst first:

- Dataview queries (`dataview`, `dataviewjs` blocks) render as raw code everywhere else. Inline fields `key:: value` are invisible even to Bases.
- Templater `<% %>`, Tasks emoji metadata, Breadcrumbs `up::` fields.
- Bases is first-party. Its views are app-specific, but its data stays in frontmatter, so the data survives.

What survives longest: Markdown links with `.md` paths, YAML frontmatter with simple types, HTML comments, plain headings. The help docs suggest turning off "Use [[Wikilinks]]" when interoperability matters.

## 9. Filenames, sync, scale

- **Portable file names:** avoid `/ \ : * ? " < > |`, a trailing space or period, and Windows reserved names (`CON PRN AUX NUL COM1-9 LPT1-9`). Also avoid `# ^ [ ]` for link safety. Some Android devices reject names with several periods or emoji. Sync reports "Unable to download file with illegal name".
- Dot-prefixed files and folders do not sync (except `.obsidian`).
- **Case-only renames are dangerous.** Links ignore case. Sync has deleted files on case-only renames. Git on macOS and Windows misses them unless you use `git mv -f`.
- **Sync merge:** Markdown merges with diff-match-patch, which can duplicate text. Other files, including `.canvas`, use last-modified-wins. A note created locally and downloaded remotely within minutes keeps the remote version (hits daily notes and Templater startup scripts).
- Never double-sync with Dropbox, iCloud or OneDrive on top of Obsidian Sync.
- **VOLATILE:** Sync per-file limit 5 MB (Standard) and 200 MB (Plus).
- **File name is identity, H1 is display.** Changing the H1 changes no links. A bulk "make filename match H1" is a bulk rename and must go through the app.
- Scale: global search caps at 100,000 results. Forum reports: 100k+ file vaults index slowly and Graph fails. Notes over 1 MB are slow to edit.

## 10. Theological and biblical tooling

**VOLATILE**, months.

- **Bible Study in Obsidian Kit** (Joschua, forum handle selfire, 2021): generator selfire1/BibleGateway-to-Obsidian (last push 2024-06). One file per chapter named `Gen 1`, numbered book folders, prev/up/next links, optional Breadcrumbs or YAML fields (`-c`, `-y`), optional alias "Genesis 1" (`-a`). Default translation World English Bible. Built on jgclark/BibleGateway-to-Markdown, whose `--newline` option makes each verse an H6, so verse links are heading links like `[[John 3#16]]` (inferred, not confirmed for the kit). Respect translation copyright: ESV allows quotation up to 500 verses.
- Verse-level links fail when verses sit inside quotes or tables, because block references cannot point into structured blocks.
- **Bible Reference** (tim-hub): active. Type `--John1:1`, `@esv` selects a translation, offline and link-only modes.
- Smaller plugins: logos-refs, Scripture Linker (Logos and Bolls links), Local Bible Ref, Verse Markers, Scripture Index. Several are not staff-reviewed.
- **Logos** has no Markdown export. Its text export drops verse anchors. Users copy from Full Preview or route highlights through Readwise (forum reports).
- **Patristic and Reformation sources:** Zotero Integration (slow maintenance), Citation Extended (active), or Pandoc citekeys `[@key]`. A full bibliographic citation per excerpt is the old commonplace rule too (see `pkm-methods.md`, Quenstedt rule 9).

## 11. Schools of thought

Do not adjudicate these. State both sides and when each one fits.

### Folders against no folders

- **Few folders, structure from properties and links.** Steph Ango (Obsidian CEO): own notes at the root, a handful of folders for outside material (References, Clippings, Attachments, Daily, Templates), a `categories` property as the main organizer, Bases for category overviews. Argument: a note belongs to many contexts. A folder forces one. Folders cost a decision at capture time.
- **Folders by purpose.** Nick Milo's ACE (Atlas, Calendar, Efforts): folders answer "where, when, how important", links answer "related to what". Tiago Forte's PARA (Projects, Areas, Resources, Archives): folders by actionability. Argument: a folder is a visible, cheap, tool-independent boundary, and it survives export to any file system.
- When each fits: folders win for material with one obvious home and an active life cycle (projects, sources). Properties and links win for ideas that belong in many places.

### Dataview against Bases

- **Migrate to Bases.** First-party, maintained, better UI, data in frontmatter. Forum users and migration guides (Practical PKM). A "Dataview to Bases" converter plugin exists.
- **Keep Dataview.** It reaches tasks, list items and inline fields, and builds richer reports. dsebastien calls the two complementary.
- Hard facts both camps accept: Dataview's last release is 2025-04. Bases reads frontmatter only.

### Tags against links against properties

- Links: every concept is a note, so the connection carries text and backlinks. Tags: cheap, no note needed, good for status and type. Properties: typed, queryable by Bases.
- Steph Ango moved his main organization into a `categories` property with links, and pluralizes tags. Many users rely on nested tags. The `pkm-methods` file covers the method side of this argument.

### Vanilla against heavy plugins

- **Vanilla:** Steph Ango, "File over app". Every plugin is lock-in and supply-chain risk, and Obsidian cannot sandbox plugins.
- **Plugins:** Templater, QuickAdd, Tasks and Dataview users. The app is a platform, and workflow automation saves real time.

### Wikilinks against Markdown links

- Wikilinks: compact, default, recommended by the official obsidian-markdown skill for in-vault links.
- Markdown links: portable to every Markdown tool. The help docs say so.

### Daily-note-centric against topic-centric

- Topic-centric: Steph Ango keeps daily notes mainly as link targets and writes in topic or unique notes.
- Daily-note-centric: journal-first workflows (Logseq style, Periodic Notes). Everything is written in the day's note and linked out. Not re-verified this pass.

## 12. Anti-pattern catalog

| Pattern | Trigger | Consequence | Fix |
|---|---|---|---|
| Outside rename | `mv`, script, filesystem MCP | Every inbound link breaks. App logs delete plus create | CLI `rename`/`move`, or rewrite every reference and run `obsidian unresolved` |
| Singular keys | `tag:`, `alias:`, `cssclass:` | Ignored since 1.9 | `tags`, `aliases`, `cssclasses` as lists |
| String where list expected | `tags: theology` | Not a tag on 1.9+ | `tags:` block list |
| Unquoted link in YAML | `source: [[Book]]` | Parses as nested list, not a link | `source: "[[Book]]"` |
| Type drift | `rating: "5"` in a Number vault | Bases sorting and filters break, UI flags the value | Read type first, write literal |
| Meaning in YAML comments | `# reviewed by X` in frontmatter | Deleted on next UI edit | Use a property |
| Numeric tag | `#1984` | Not a tag | `#y1984` or a property |
| Inline block id on a table or callout | `| a | b | ^id` | Reference does not resolve | `^id` on its own line, blank lines around |
| Unclosed `%%` | Partial comment edit | Rest of note hidden in Reading view | Close it, or use `<!-- -->` |
| Unescaped pipe | `[[Note|A]]` in a table | Columns break | `[[Note\|A]]` |
| Link to alias | `[[AI]]` | Unresolved | `[[Artificial Intelligence|AI]]` |
| Template syntax in new file | `<% ... %>` written while Templater trigger is on | Code executes | Never write it outside templates |
| Edit open note | Agent writes while user edits | Stale view, merged text, hidden body | Avoid open notes, use CLI append or REST `If-Match` |
| Trusting exit code | CLI command fails | Reports success | Parse output |
| Backslashes via CLI | LaTeX through `content=` | `\t`, `\n` corrupted | Write file directly |
| Case-only rename | `faith.md` to `Faith.md` with git or Sync | Lost or deleted file | Two-step rename through the app |
| Illegal names | `:` or trailing period, created on Linux | Sync skips on Windows and Android | Portable names |
| Query right after bulk edit | Verify via Bases or backlinks | Stale results | Rebuild cache, verify by reading files |
| Dataview inline fields as data | `key:: value` | Invisible to Bases and every other tool | Frontmatter properties |
| Duplicate base names | Two `Faith.md` in different folders | Bare links ambiguous, meaning shifts later | Unique names, or qualify links |
| Plugin as a fix | "Install X" for a one-time problem | New lock-in and supply-chain risk | Core feature or one-time script |

## 13. Authorities

- **Obsidian help docs** (github.com/obsidianmd/obsidian-help, `en/`): primary reference for syntax, properties, Bases, CLI, Sync. Fetch with `gh api`.
- **Changelog** (obsidian.md/changelog) and **obsidian-releases** GitHub releases: version facts and dates.
- **obsidianmd/obsidian-skills**: the official agent guidance. Its obsidian-cli and obsidian-markdown skills hold the agent-specific traps (exit codes, backslashes, quoted YAML links).
- **jsoncanvas.org**: Canvas spec.
- **Steph Ango** (kepano, CEO): stephango.com/vault and /file-over-app, the canonical minimal-folder, property-first, file-over-app position.
- **Nick Milo** (Linking Your Thinking): ACE folders, Maps of Content.
- **Plugin authors:** blacksmithgu (Dataview, Datacore), coddingtonbear (Local REST API), mnaoumov (rename handlers), Vinzent03 (obsidian-git), SilentVoid13 (Templater).
- **Obsidian forum** (forum.obsidian.md): bug reports and staff replies. Treat non-staff answers as unverified.

## 14. Severity rubric

- **Blocker:** an edit that breaks references across the vault (outside rename, bulk move), deletes content (permanent delete, unclosed comment hiding text before a destructive save, Sync last-write-wins on a canvas), or executes code (template syntax in a new file).
- **Major:** a property type change or deprecated key that silently drops data from Bases or tags. Meaning stored where the app deletes it (YAML comments). A plugin recommendation that adds lock-in for a one-time problem. Editing an open note.
- **Minor:** a single broken link or block reference, an unescaped table pipe, a link to an alias, a non-portable file name in a single-OS vault.
- **Nit:** flow-style lists that the app will reformat, inconsistent casing of tags, a callout type that falls back to `note`.
- **Insight:** a core feature replaces a plugin (Bases for a simple Dataview table, Note composer for manual splitting), or a portability improvement worth making.

---

**Source research:** `~/.claude/local/research-notes/obsidian.md` (full notes with URLs and confidence marks, 2026-11-30).

## Changelog

- 2026-11-30: Created. Research pass verified versions 1.9 to 1.15.1, CLI, Bases, plugin status, MCP server list.
