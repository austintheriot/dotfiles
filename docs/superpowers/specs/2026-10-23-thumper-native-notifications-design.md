# thumper: native macOS notifications that follow system Focus

Status: draft for review, 2026-10-23.
Amends: `docs/superpowers/specs/2026-10-15-agent-notify-design.md` (sections 4.1, 6.5, 7.1, 8, 9.2, 11).
Evidence: probe rounds 1 to 7 (macOS 26.6.2 VMs). The results table is kept in the session scratchpad, and section 12 copies the facts this design depends on.

## 1. Intent

The thumper card panel blocks other macOS notifications and ignores system Focus. On macOS, thumper must post real macOS notifications instead:

- Notifications sit in the same stack as other apps and appear in Notification Center.
- Notifications follow the system Focus and do-not-disturb settings. During Focus, thumper stays quiet until the user checks.
- A click still takes the user to the agent's tmux pane.
- When Focus ends, the notifications that Focus held back show again.

The user's own words: "Should follow the general system dnd settings", "just use whatever system switch is in place", "Should show it the suppressed notifications", and "I don't want to have to manually configure stuff for every focus mode I use".

## 2. Goals, non-goals, anti-goals

Goals:

1. `thumperd` posts one macOS notification per live card, through `UNUserNotificationCenter`, under its existing bundle id `dev.dotfiles.thumperd`.
2. A click on a notification runs the existing focus plan for that card. Closing a notification acts as the card's close button.
3. A notification goes away when its card goes away: pane focus, a click that reached the pane, a new turn, or a session end.
4. thumper reads the system Focus state through one Shortcuts shortcut, `thumper-focus`, and posts the held notifications again when Focus ends. One shortcut covers every Focus mode.
5. thumper ships the shortcut as a signed file. Setup on a new Mac is one click on "Add Shortcut" and, later, one click on "Always Allow".
6. When the user refuses notification permission, thumper falls back to the card panel and says so in `thumper status` and `thumper doctor`.
7. `thumper doctor` names every broken or partial piece of this setup and the one action that fixes it.

Non-goals:

- Linux. Linux keeps the card panel and `thumper dnd`, unchanged.
- Breaking through Focus. That needs the time-sensitive entitlement, which needs a paid Apple Developer account (probe round 2, row 6). The user declined that for now.
- Issue https://github.com/austintheriot/dotfiles/issues/14 (minimize the card stack). On macOS the cards go away, so the issue is moot there. It stays open for Linux.
- Action buttons on the notification. A plain click jumps. The probe showed that extra buttons sit behind an "Options" menu and cost a click.
- A tmux status segment for system Focus. The macOS menu bar already shows Focus.

Anti-goals (a failure even if it technically works):

- A notification that interrupts the user during Focus.
- A notification that Focus held back and that never shows again after Focus ends.
- A permission prompt that repeats every few seconds.
- Setup that must be repeated for each Focus mode.
- Two do-not-disturb switches that can disagree. On macOS, system Focus is the only switch.

## 3. Constraints

- Ad-hoc code signing only. No entitlements (probe round 2, rows 1 and 6).
- macOS 26 floor (`LSMinimumSystemVersion` 26.0, unchanged).
- The core crate stays pure: no IO, no clock, no randomness. Every new rule is a function of plain data (`thumper-core/src/lib.rs` header).
- The actor never blocks. A Focus check can wait minutes on a permission prompt, so it runs on its own thread.
- The repository is public. The signed shortcut file is committed only with a test that proves what is inside it (section 7.4).
- Pinned dependency versions (`=x.y.z`), as in `app/Cargo.toml`. `objc2-user-notifications 0.3.2` and `block2 0.6.2` are already in `Cargo.lock`.

## 4. Decided by the user

- Native notifications replace the cards on macOS. Linux keeps the cards.
- During Focus, stay quiet. Follow system Focus. No Focus breakthrough.
- `thumper dnd` goes away on macOS. System Focus is the only switch.
- The user sets `thumperd` to Alerts (Persistent) in System Settings, so a notification stays until it is handled.
- After Focus ends, show the notifications that Focus held back.
- No paid developer entitlement.
- No setup per Focus mode.
- Ship the shortcut as a file signed on the user's Mac ("try signing first, since you can handle that more autonomously").

## 5. Architecture

```
agent hook ──► socket ──► actor: update(state, input, now) ──► effects
                              │                                  │
                              │ view(state, now)                 ├─ CheckSystemFocus ──► focus-check thread ──► shortcuts run thumper-focus
                              ▼                                  │                              │
                    MacPresenter.present(model)                  └─ RepostNotifications         └─► DaemonInput::SystemFocusChecked
                       │ surface = Native ─► NativeNotifier ─► UNUserNotificationCenter
                       └ surface = Cards  ─► PanelPresenter (unchanged)
UNUserNotificationCenter delegate ─► UiIntent::Clicked / UiIntent::Closed
settings poll (30 s) ─► DaemonInput::NotificationAccess
```

Ownership:

| Entity | Created by | Owned by | Consumed by | Decided by |
|---|---|---|---|---|
| System Focus state (`SystemFocusState`) | `DaemonState::default` | the actor | `view`, `status_report` | core `update` |
| Notification access (`NotificationAccess`) | the settings poll | the actor (in `DaemonState`) | `view` (surface choice), `status_report` | core `update` |
| Posted-notification record | `NativeNotifier` | `NativeNotifier` | `NativeNotifier` | core `native_plan` (pure) |
| The `shortcuts` child process | the focus-check thread | `ShortcutsFocusChecker` | the same thread | core (when to start one) |
| The delegate object | `macos::run` | the notification center (retained for the process life) | macOS | none |

### 5.1 The surface

`PanelViewModel` gains `surface: Surface` (`Native` or `Cards`). The core chooses it:

| `NotificationAccess` | Surface |
|---|---|
| `Unsupported` (the default, every platform without a native notifier) | `Cards` |
| `Unknown`, `NotAsked`, `Allowed { .. }` | `Native` |
| `Denied` | `Cards` |

`Allowed { style: AlertStyle }` with `AlertStyle { None, Banner, Alert }`. macOS `authorized`, `provisional`, and `ephemeral` all map to `Allowed`. Style `None` still chooses `Native`: notifications reach Notification Center, and doctor warns (section 5.5). (My call, from the builder check.)

`Unknown` and `NotAsked` choose `Native`, because the settings answer arrives within milliseconds of startup and the daemon has no cards at startup. When access later reads `Denied`, every live card moves to the panel at once, so nothing is lost.

For `Surface::Native`, `view` changes in two ways:

- `MAX_VISIBLE_INFO_CARDS` does not apply. Every live card is in `cards`, and `finished_row` is empty. Notification Center is the history.
- A `Folded` card stays in `cards`. On macOS no card folds in practice, because the default `InfoLifetime` is `UntilHandled` and DND is gone, but the rule must be total.

- Pane focus does not hide a card at once. The focus dwell (`FOCUS_DWELL_MS`, 1 s) still clears it. On the panel a quick pass through a pane hides and shows a card silently. On Native the same pass would remove the notification and post it again as a new banner. (My call, from the builder check.)

Every other `view` rule stays: a shared screen hides the body, and a closed attention card comes back after `SNOOZE_MS`.

### 5.2 Native notifications

`NativeNotifier` (app crate, macOS) implements `ToastPresenter`. The diff between what it posted and the new model is a pure core function:

```rust
pub fn native_plan(ledger: &NativeLedger, model: &PanelViewModel) -> NativePlan;
pub fn repost_plan(model: &PanelViewModel) -> NativePlan;
```

Rules:

- One notification per card. The notification identifier is the card id. The probe proved that the same identifier replaces a notification in place (round 2, row 3).
- `title` = the card's location line, `subtitle` = the session title, `body` = the card's note when it has one, else the card body. While the screen is shared the body is empty. A note change is a content change. So a click that fails to reach the pane (`TmuxFailed`, `RaiseFailed`, `SessionGone`) posts the notification again with "Switch failed: ..." in the body, with no sound. (My call, from the builder check.)
- `thread_identifier` = the location line, so notifications group per tmux window and repository.
- A card id in the model and not in `posted`: post it. An attention notification carries the default notification sound only the first time its id is posted. A card that comes back after a snooze, or after access returns from `Denied`, posts with no sound, the same as the panel. Info notifications carry no sound. (My call, from the builder check.)
- The notifier remembers the ids that already rang, at most `RUNG_LIMIT` (512), oldest dropped first.
- A card id in both, with different content: post it again, with no sound.
- A card id in `posted` and not in the model: remove it from Notification Center (`removeDeliveredNotificationsWithIdentifiers`).
- `repost_plan`: post every card in the model again, with no sound. This is the "Focus ended" action.
- At startup, the notifier removes every delivered notification. The previous daemon's cards did not survive the restart, so their notifications must not either.

The core no longer emits `Effect::PlaySound` while the surface is `Native`. `afplay` ignores Focus, and the notification sound obeys it. The 3 s sound gap and the "replaced a visible attention card" rule do not apply to native sounds. macOS manages notification sounds.

The delegate:

- `willPresentNotification`: present as banner, list and sound.
- `didReceiveNotificationResponse` with the default action: `UiIntent::Clicked { card_id }`.
- `didReceiveNotificationResponse` with `UNNotificationDismissActionIdentifier`: `UiIntent::Closed { card_id }`. The category `agent` sets `CustomDismissAction`, so macOS reports a dismiss (probe round 2, row 5).
- An identifier that does not parse as a `CardId` is logged and dropped.

Permission:

- At startup, when the status is `NotAsked`, the app requests alert and sound permission once.
- A settings poll every 30 s reads `authorizationStatus` and `alertStyle` and sends `DaemonInput::NotificationAccess`. A change in System Settings reaches the daemon within 30 s.
- `Denied` means macOS drops every notification without an error (probe round 2, row 2). That is why the surface falls back to cards.

### 5.3 System Focus

The checker runs `/usr/bin/shortcuts run thumper-focus` and returns one `SystemFocusCheck`:

| Child result | `SystemFocusCheck` |
|---|---|
| exit 0, stdout not empty after trim | `Named(mode)`, for example `Named("Work")` |
| exit 0, stdout empty | `Empty` |
| exit not 0, or the child did not start | `Failed(reason)`, with the first stderr line or the spawn error |
| no checker on this platform | `Unsupported` |

The core measures how long each check took, from the `now` when it emitted `Effect::CheckSystemFocus` to the `now` when the result arrived. A check that took longer than `TRUSTED_CHECK_MS` (3 s) was slow. A slow check means a permission prompt was on screen, because a warm check takes 0.3 to 0.4 s and a cold check 0.9 to 1.7 s (probe rounds 6 and 7).

Readings:

```rust
pub enum FocusReading {
    Unknown,                         // no check finished yet
    Off,                             // a fast, empty check
    On { mode: DisplayText },        // any check that named a mode
    Unclear,                         // a slow, empty check: "Don't Allow", or Focus ended while a prompt waited
    Unavailable { reason: FocusUnavailable },
}
pub enum FocusUnavailable { Unsupported, Failed(DisplayText) }
```

Only a fast, empty check is `Off`. This rule fixes problem 2 from probe round 7: "Don't Allow" returns the same empty output as "Focus off", but only after a prompt, so it is always slow. The prompt never appears while Focus is off (probe rounds 6 and 7), so a fast empty answer is trustworthy.

When to check (on every `Tick`):

- The surface is `Native`, or access is `Denied` (section 5.3a).
- At least one card is live (`view(state, now).cards` is not empty). With no live notification there is nothing to show again, so thumper does not run the shortcut at all.
- No check is in flight (`checking_since` is `None`). This rule fixes problem 3 from probe round 7: two runs never overlap.
- The reading is not `Unavailable { Unsupported }`.
- `now >= next_check_at`.

After a result, `next_check_at`:

| Result | Next check |
|---|---|
| fast, any reading | `now + FOCUS_POLL_MS` (15 s) |
| slow and empty, the first in a row | `now + FOCUS_POLL_MS` |
| slow and empty, the second or later in a row | `now + PROMPT_BACKOFF_MS` (30 min) |

`slow_in_a_row` counts slow empty results only. A slow `Named` result means the user clicked "Always Allow", so it resets the count to 0. (My call, from the builder check: a busy machine can also make a check slow. Counting only slow empty results keeps a busy machine with Focus on out of the backoff. A busy machine with Focus off can still reach it, and then a repost is up to 30 minutes late. That risk is in section 9.)
| `Failed` | `now + FAILED_RETRY_MS` (5 min) |
| `Unsupported` | never |

The backoff fixes the nagging case. "Don't Allow" is not remembered (probe round 7, row 7), and "Allow Once" is not remembered either. I expect that from its name and did not test it. Either answer makes every check prompt again. Two slow checks in a row mean the user keeps refusing, so thumper waits 30 minutes, and `thumper doctor` tells the user to click "Always Allow".

A check is never killed on a timer. A check killed while its prompt is on screen jams every later check until the stuck processes die (probe round 7, row 9). The in-flight check waits for the user. `status` reports it as waiting for permission after `TRUSTED_CHECK_MS`. The checker kills the child's process group only when the daemon stops.

Showing held notifications again:

- `fresh` is true when the reading came from a check that finished while a card was live. Every check result sets it. When no card is live, it is false, because checks stop and the reading goes stale. When no card is live and `slow_in_a_row < 2` and the reading is not `Unavailable { Failed }`, `next_check_at` becomes `now`, so the first card after an idle gap starts a check at once. (Ruling during Task 2 review: without this a new card waited up to `FOCUS_POLL_MS`.)
- `missed` is true when, at some tick, a card was live and either the reading was fresh and `On` or `Unclear`, or a check was awaiting permission. It covers notifications that Focus held back and notifications that were on screen when Focus started. `Unknown`, `Unavailable`, and a stale reading do not set it. Without that rule the first card after every daemon start, and the first card after an idle Focus ended, would post twice. (Refined after the builder check.)
- On a reading of `Off`: when `missed` is true and a card is live, the core emits `Effect::RepostNotifications` and sets `missed` to false.
- When no card is live, `missed` is false.

Why a false `Off` costs little: macOS hides notifications during Focus whatever thumper does. A repost during Focus lands in Notification Center again and interrupts nothing. The next check reads `On`, sets `missed` again, and the real end of Focus shows them.

`DaemonState` gains:

```rust
pub struct SystemFocusState {
    pub reading: FocusReading,
    pub checking_since: Option<EpochMs>,
    pub next_check_at: EpochMs,
    pub slow_in_a_row: u8,
    pub fresh: bool,
    pub missed: bool,
    pub ring_pending: bool,
}
```

### 5.3a Denied: the card panel follows Focus

The user decided this on 2026-10-23, after the builder check. When access is `Denied`, the surface is `Cards`, and the panel follows system Focus with the same checker.

- Checks run for `Native`, and for `Cards` when access is `Denied`. Linux (`Unsupported`) never checks.
- "A card is live" counts cards before the Focus hold below, so a held card keeps the checks running.
- `held_by_focus(state, now)` is true when access is `Denied`, the reading is not `Unavailable`, and the reading is not a fresh `Off`. While it is true, the view has no cards. The finished row stays: it is history and interrupts nothing. (Ruling during Task 2 review: holding the finished row made it vanish with Focus off once the last card folded.)
- A card offered while held does not play a sound. It sets `ring_pending`. When a check reads a fast `Off` and `ring_pending` is true, the core emits `Effect::PlaySound` once and clears `ring_pending`.
- A result: the first attention card after an idle gap shows about 0.4 s late (one warm check), and its sound plays then. During Focus nothing shows or plays. When Focus ends, the held cards show and one sound plays.
- `RepostNotifications` is for `Native` only.

### 5.4 `thumper dnd` on macOS

- `thumper dnd on` and `thumper dnd off` exit 2 with: `on macOS thumper follows system Focus: turn Focus on or off in Control Center`.
- `thumper dnd status` prints the Focus reading: `on (Work)`, `off`, `unknown`, `waiting for the Shortcuts permission prompt`, or `unavailable: <reason>`.
- At startup on macOS the daemon clears `dnd.json` to off, so an old `dnd on` cannot hold notifications back forever.
- Linux is unchanged.

### 5.5 Status and doctor

`StatusReport` gains two fields. Both use `#[serde(default)]`, so a newer CLI reads an older daemon's report:

```rust
pub struct StatusReport { /* existing fields */ pub notifications: NotificationStatus, pub system_focus: SystemFocusStatus }
pub struct NotificationStatus { pub surface: Surface, pub access: NotificationAccess }
pub struct SystemFocusStatus { pub reading: FocusReading, pub awaiting_permission: bool, pub slow_in_a_row: u8 }
```

`awaiting_permission` is true when a check has been in flight longer than `TRUSTED_CHECK_MS`.

`thumper status` adds two lines:

```
notifications: native, alerts
system focus: on (Work)
```

`thumper doctor` adds these checks on macOS only, from the daemon's report:

| Check | Pass | Warn | Fail |
|---|---|---|---|
| `notifications` | `Allowed`, style Alerts | `Allowed`, style Banners: "banners vanish after 5 s: set System Settings > Notifications > thumperd > Alert style to Persistent". `Allowed`, style None: "notifications go only to Notification Center: set System Settings > Notifications > thumperd > Alert style to Persistent". `Unknown` or `NotAsked`: "not answered yet: run doctor again in 30 s" | `Denied`: "cards instead of notifications: allow thumperd in System Settings > Notifications" |
| `focus shortcut` | `Off`, `On`, or `Unknown` with no check needed yet | `awaiting_permission`: "click Always Allow in the Shortcuts prompt". `slow_in_a_row >= 2` or `Unclear`: "Focus checks were slow: Shortcuts asked to share Focus and got no Always Allow, or the Mac was busy. During a Focus, run `shortcuts run thumper-focus` and click Always Allow" | `Unavailable { Failed }`: "install the shortcut: `open ~/Applications/thumperd.app/Contents/Resources/thumper-focus.shortcut` and click Add Shortcut" |
| `focus shortcut signature` | more than 30 days to `SIGNED_SHORTCUT_EXPIRES_MS` | 30 days or less: "the signed shortcut expires on <date>: run `bun scripts/sign-focus-shortcut.ts` and commit the result" | expired: same text. Existing installs keep working. I did not test this, so the check says "new installs can fail" |

The signature check reads a constant in the CLI. The constant is tied to the committed file by a test (section 7.4).

## 6. The shortcut

Contents: one action, `is.workflow.actions.dnd.getfocus` (Get Current Focus), no parameters. The name is `thumper-focus`. macOS takes the name from the file name on import (probe round 7, row 4).

Files, all under `tools/thumper/app/resources/`:

| File | What |
|---|---|
| `thumper-focus.plist` | The unsigned source, XML, reviewable in a diff |
| `thumper-focus.shortcut` | The signed file, binary (AEA1 container) |
| `thumper-focus.signature.json` | `{ "not_after": "2027-11-16T20:04:16Z", "leaf_subject": "..." }`, written by the signing script |

`scripts/sign-focus-shortcut.ts` converts the plist to binary with `plutil`, runs `shortcuts sign --mode anyone`, reads the signing certificate's expiry, and writes the signed file and the JSON file. It needs an iCloud account, so it runs only on the user's Mac. It sends the one-action shortcut to Apple. The user approved that on 2026-10-23.

What the signed file reveals (probe round 7, rows 1 and 2): an Apple certificate chain with a random leaf id that changes on every signing, and the one action. No name, email, or phone number. Apple's servers can link the signing request to the iCloud account. The file cannot.

What the signature proves (security review, 2026-10-23): only that some iCloud account signed the file in "anyone" mode. Anyone can sign a shortcut that runs a shell script. So the repo pins the content: `tests/leak-binary-allow` lists the file with its sha256, the leak guard admits a binary only when its path and hash match that list, and install verifies the hash, the Apple Root CA - G3 fingerprint, the archive entries, and the one action before `codesign` and `open`, and stops the install when any check fails. A re-sign changes the hash, so the re-sign commit must update the allowlist, and that commit is the review point.

Install (`scripts/install.ts`):

1. Copy `thumper-focus.shortcut` to `~/Applications/thumperd.app/Contents/Resources/` before `codesign`, so the signature seals it.
2. When launchd is managed (no `--no-launchd`) and `shortcuts list` has no line `thumper-focus`, run `open <bundle copy>` and print: `thumper install: click "Add Shortcut" in the Shortcuts window`.
3. Never open it when the shortcut exists, so `config build` stays quiet on every later build.

The first check during a Focus shows "Allow "thumper-focus" to output 1 focus?". That prompt cannot be triggered at install time, because it appears only while a Focus is on. The user answers it once, when it first appears.

## 7. Testing

### 7.1 Core (pure, `cargo test -p thumper-core`)

- Surface choice for every `NotificationAccess` value.
- `view` for `Surface::Native`: no cap, no finished row, folded cards stay.
- No `PlaySound` on `Native`. `PlaySound` unchanged on `Cards`.
- Focus checks: the five conditions, single flight, the next-check table, the slow rule at exactly `TRUSTED_CHECK_MS` (3000 ms is fast, 3001 ms is slow), the backoff on the second slow check, and `Unsupported` stops checks for good.
- Repost: Focus on then off with a live card reposts once. A false `Off` during Focus followed by `On` and a real `Off` reposts again. No live card means no repost. A fast empty reading with `missed` false means no repost.
- `native_plan` and `repost_plan`: new, changed, removed, sound only on a new attention card, shared-screen body.
- Status: the new fields, and `awaiting_permission` from `checking_since`.
- A property test: over any sequence of inputs, at most one check is in flight.

### 7.2 Daemon (`cargo test -p thumper-daemon`)

- `ShortcutsFocusChecker` against a stand-in script (the `tmux_stub` pattern): prints `Work`, prints nothing, exits 1 with stderr, sleeps 5 s. Assert the `SystemFocusCheck` each time, and that `stop` kills a sleeping child's process group.
- An end-to-end actor test with a scripted fake checker and `RecordingPresenter`: a card arrives, the checker answers `On`, then `Off`, and the presenter records exactly one repost.

### 7.3 CLI (`cargo test -p thumper`)

- `dnd on`, `dnd off`, `dnd status` on macOS and on Linux.
- The doctor table in section 5.5, row by row, with the `healthy()` facts pattern.
- `status_text` lines.
- An old report without the new fields still decodes.

### 7.4 Install and the signed file (`bun test` in `tools/thumper`)

- `planInstall` names the bundle resource path and the shortcut name.
- The shortcut name in TypeScript matches the Rust constant (the `LAUNCHD_LABEL` test pattern).
- macOS only: the committed signed file decrypts with its own leaf key to exactly one action, `is.workflow.actions.dnd.getfocus`. This is the supply-chain guard for an opaque file in a public repository.
- macOS only: `thumper-focus.signature.json` matches the leaf certificate's expiry, and the CLI constant matches the JSON.

### 7.5 Manual, on the user's Mac

1. `config build --tools`. The Shortcuts window opens once. Click "Add Shortcut".
2. Turn on Do Not Disturb. Make an agent finish a turn. No banner shows. The "Allow thumper-focus" prompt shows. Click "Always Allow".
3. Turn off Do Not Disturb. Within 15 s the held notification shows as a banner.
4. Click it. tmux selects the agent's pane.
5. Run `thumper doctor`. Every new check passes.

Step 2 also answers an open question: whether the prompt appears for a check that runs from the LaunchAgent. Round 6 answered the prompt from Terminal first.

## 8. Left to the builder

- Module and file names inside the app crate.
- The exact objc2 code for the delegate's instance variables.
- The `.icns` build step (`sips` and `iconutil` from `icons/icon.png`) and `CFBundleIconFile`.
- Log lines and their fields.

## 9. Risks

| Risk | Effect | Mitigation |
|---|---|---|
| The signature expires on 2027-11-16 | New installs can fail to import. I did not test an expired import | Doctor warns 30 days before. One command re-signs |
| The prompt does not appear for a check from the LaunchAgent | The check waits forever, and Focus never reads | `awaiting_permission` in doctor. Manual step 2 tests it |
| A future macOS changes the prompt or the output text | Readings go `Unclear` or wrong | `On` needs only non-empty output. Doctor shows the reading |
| The user renames or deletes the shortcut | `Failed`, no repost after Focus | Doctor fail row with the `open` command |
| A repost re-presents a notification that is already visible | One extra banner after Focus | Accepted |
| A busy machine makes two Focus-off checks in a row slow | The 30 min backoff starts, and a repost after Focus can be up to 30 min late | Only slow empty results count. Doctor names both causes. Accepted |

## 10. Open questions

None. Every question from probe rounds 1 to 7 has an answer above or a manual step in section 7.5.

## 11. Delivery order

1. Core: surface, native view, no native `PlaySound`.
2. Core: system Focus state machine and repost.
3. Core: `native_plan`, `repost_plan`, status fields.
4. Daemon: checker trait, `ShortcutsFocusChecker`, actor wiring, `repost`, stop.
5. App: `NativeNotifier`, delegate, settings poll, `MacPresenter`, `dnd.json` clear.
6. CLI: `dnd` on macOS, status lines, doctor checks.
7. Shortcut resources, signing script, install, icon, and the tests in section 7.4.
8. Manual steps in section 7.5.

## 12. Evidence this design depends on

| Fact | Probe |
|---|---|
| A bundled, ad-hoc signed Tauri app posts and receives clicks, also after a restart | round 1, probe D |
| Re-signing keeps permission | round 2, row 1 |
| Denied permission drops posts silently | round 2, row 2 |
| Same id replaces, remove by id works, thread id groups | round 2, rows 3 and 4 |
| The dismiss action arrives with `CustomDismissAction` | round 2, row 5 |
| Focus hides active and time-sensitive notifications. Time-sensitive needs a paid account | round 2, row 6 |
| Only the user can set Alerts | round 2, row 7 and round 3, row 3 |
| Notifications held by Focus do not show again on their own. Reposting the same ids shows them | round 3, row 1 |
| Get Current Focus reads every mode, from a LaunchAgent, for scheduled Focus | round 6 |
| A signed file imports with one click on a Mac with no iCloud | round 7, row 4 |
| "Don't Allow" returns empty and is not remembered | round 7, row 7 |
| A killed run during a prompt jams later runs | round 7, row 9 |
