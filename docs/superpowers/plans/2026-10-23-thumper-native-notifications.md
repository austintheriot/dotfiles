# thumper native macOS notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On macOS, thumperd posts one native notification per live card, follows system Focus through the `thumper-focus` shortcut, and posts the held notifications again when Focus ends.

**Architecture:** The pure core gains three decisions: the surface (native or cards), the system Focus state machine, and the native notification diff. The daemon gains a Focus checker that runs `shortcuts` on its own thread, and the macOS app gains a `UNUserNotificationCenter` notifier and delegate. The CLI, doctor, and install script report and set up each piece.

**Tech Stack:** Rust 2024 (thumper-core, thumper CLI, thumper-daemon, thumperd on Tauri 2.12.4), objc2 0.6.5, objc2-user-notifications 0.3.2, block2 0.6.2, TypeScript on Bun 1.3.14, macOS `shortcuts`, `plutil`, `aea`, `aa`, `sips`, `iconutil`.

**Spec:** `docs/superpowers/specs/2026-10-23-thumper-native-notifications-design.md`. It amends `docs/superpowers/specs/2026-10-15-agent-notify-design.md`.

## Global Constraints

- thumper-core stays pure: no IO, no clock, no randomness. Time arrives as `EpochMs`.
- The actor never blocks. A Focus check runs on its own thread and is never killed on a timer. Only `Daemon::stop` kills it.
- Ad-hoc code signing only. No entitlements.
- Pinned versions: `objc2-user-notifications = "=0.3.2"`, `block2 = "=0.6.2"` (both already in `tools/thumper/Cargo.lock`).
- Constants, exact: `TRUSTED_CHECK_MS = 3_000`, `FOCUS_POLL_MS = 15_000`, `PROMPT_BACKOFF_MS = 1_800_000`, `FAILED_RETRY_MS = 300_000`, `NOTIFICATION_SETTINGS_POLL = 30 s`, `SIGNATURE_WARN_DAYS = 30`.
- Names, exact: shortcut `thumper-focus`, program `/usr/bin/shortcuts`, notification category `agent`, bundle id `dev.dotfiles.thumperd`, resource `Contents/Resources/thumper-focus.shortcut`.
- Signed shortcut expiry: `2027-11-16T20:04:16Z`, which is `1_826_395_456_000` ms.
- New `StatusReport` fields carry `#[serde(default)]`.
- Linux behaviour does not change. `thumper dnd` on Linux does not change.
- Repo rules: Rust 2024 workspace lints (`unsafe_code = "deny"`, allowed per file only with a reason, as in `app/src/macos/panel.rs`), no comments unless the why is hidden, no single-letter names, STE-shaped prose, no em dashes.
- Commits: `config add <paths>` then `config commit -m "<message>" -- <paths>`. Stage named paths only. The pre-commit hook runs `tests/leak-check.sh`. Never `--no-verify`.

## Review Focus

1. **The first card after startup posts twice.** At startup the reading is `Unknown`. If `missed` counted `Unknown`, the first fast `Off` check would repost a card that was never held. Expected: `missed` counts only `On`, `Unclear`, and a check that is awaiting permission. Test added to Task 2.
2. **A card arrives while a check is in flight.** Expected: no second check starts, and the result of the first check still applies to the new card. Test added to Task 2.
3. **Notification access turns `Denied` while native notifications are live.** Expected: the next model has `surface: Cards`, the live cards move to the panel (held while Focus is on, spec 5.3a), and the native notifier removes everything it posted. Tests added to Tasks 1, 2 and 6.
4. **A delegate identifier that is not a card id** (an old notification from a previous build, or another app's id format). Expected: logged and dropped, no panic. Test added to Task 6.
5. **The daemon stops while a check waits on the prompt.** Expected: `Daemon::stop` kills the child's process group and still finishes within its limits. Test added to Task 5.

---

## File Structure

| File | Responsibility |
|---|---|
| `crates/thumper-core/src/native.rs` (new) | `Surface`, `NotificationAccess`, `AlertStyle`, `surface_for`, `NativeNotification`, `native_plan`, `repost_plan` |
| `crates/thumper-core/src/system_focus.rs` (new) | `FocusReading`, `SystemFocusCheck`, `SystemFocusState`, constants, the check scheduler and result rules |
| `crates/thumper-core/src/state.rs` | two new `DaemonState` fields |
| `crates/thumper-core/src/update.rs` | two inputs, two effects, sound gated by surface, calls into `system_focus` |
| `crates/thumper-core/src/view.rs` | `PanelViewModel.surface`, the native view rules |
| `crates/thumper-core/src/status.rs` | `NotificationStatus`, `SystemFocusStatus` |
| `tools/thumper/daemon/src/services.rs` | `SystemFocusChecker`, `NoSystemFocus`, `ToastPresenter::repost`, `Services.system_focus` |
| `tools/thumper/daemon/src/system_focus.rs` (new) | `ShortcutsFocusChecker`, `parse_check` |
| `tools/thumper/daemon/src/actor.rs` | the two effects, `DaemonHandle::report_notification_access`, stop |
| `tools/thumper/app/src/macos/notifications.rs` (new) | `NativeNotifier`, delegate, permission, settings poll |
| `tools/thumper/app/src/macos/presenter.rs` (new) | `MacPresenter`, routing by surface |
| `tools/thumper/app/src/macos/mod.rs` | wiring, `dnd.json` cleared at startup |
| `crates/thumper/src/{invocation,context,render,doctor,main}.rs` | `Inputs.platform`, `dnd` on macOS, status lines, doctor checks |
| `tools/thumper/app/resources/thumper-focus.{plist,shortcut,signature.json}` (new) | the shortcut source, signed file, expiry record |
| `tools/thumper/scripts/focus-shortcut.ts` (new) | reads the signed file: header, leaf expiry, actions |
| `tools/thumper/scripts/sign-focus-shortcut.ts` (new) | signs the shortcut, writes the expiry record |
| `tools/thumper/scripts/install-plan.ts`, `install.ts` | resource copy, icon, first-time import |

---

### Task 1: Core surface and native view

**Files:**
- Create: `crates/thumper-core/src/native.rs` (types part only)
- Modify: `crates/thumper-core/src/lib.rs`, `state.rs`, `update.rs`, `view.rs`, `tools/thumper/app/src/macos/panel.rs` (test helper `view()` gains the field)
- Test: inline `#[cfg(test)]` in `native.rs`, `update.rs`, `view.rs`

**Interfaces:**
- Produces:
  - `pub enum AlertStyle { None, Banner, Alert }`
  - `pub enum NotificationAccess { #[default] Unsupported, Unknown, NotAsked, Allowed { style: AlertStyle }, Denied }`
  - `pub enum Surface { Native, #[default] Cards }`
  - `pub fn surface_for(access: NotificationAccess) -> Surface`
  - `DaemonState.notification_access: NotificationAccess`
  - `DaemonInput::NotificationAccess(NotificationAccess)`
  - `PanelViewModel.surface: Surface`
  - All three enums: `Debug, Clone, Copy, PartialEq, Eq, Default (where marked), Serialize, Deserialize`, `#[serde(rename_all = "snake_case")]` (`NotificationAccess` with `#[serde(tag = "type")]`), and `#[cfg_attr(feature = "ts", derive(ts_rs::TS))]` on `Surface`.

- [ ] **Step 1: Write the failing tests**

```rust
// native.rs
#[test]
fn the_surface_follows_notification_access() {
    let cases = [
        (NotificationAccess::Unsupported, Surface::Cards),
        (NotificationAccess::Unknown, Surface::Native),
        (NotificationAccess::NotAsked, Surface::Native),
        (NotificationAccess::Allowed { style: AlertStyle::Alert }, Surface::Native),
        (NotificationAccess::Allowed { style: AlertStyle::Banner }, Surface::Native),
        (NotificationAccess::Denied, Surface::Cards),
    ];
    for (access, expected) in cases {
        assert_eq!(surface_for(access), expected, "{access:?}");
    }
}

// view.rs
#[test]
fn the_native_view_has_no_cap_no_finished_row_and_keeps_folded_cards() {
    let mut state = DaemonState { notification_access: NotificationAccess::Unknown, ..DaemonState::default() };
    for (number, name) in [(1, "a"), (2, "b"), (3, "c"), (4, "d")] {
        info(&mut state, number, name);
    }
    set_card(&mut state, "a", |shown| shown.phase = CardPhase::Folded);
    let model = view(&state, EpochMs(5));
    assert_eq!(model.surface, Surface::Native);
    assert_eq!(model.cards.len(), 4);
    assert!(model.finished_row.is_empty());
}

#[test]
fn the_native_view_keeps_a_card_while_its_pane_is_focused_until_the_dwell_clears_it() {
    let mut state = DaemonState { notification_access: NotificationAccess::Unknown, ..DaemonState::default() };
    needs(&mut state, 1, "a");
    state.focus = Some(FocusedPane { pane: pane(1), since: EpochMs(2) });
    assert_eq!(view(&state, EpochMs(2)).cards.len(), 1);
    let mut cards = DaemonState::default();
    needs(&mut cards, 1, "a");
    cards.focus = Some(FocusedPane { pane: pane(1), since: EpochMs(2) });
    assert!(view(&cards, EpochMs(2)).cards.is_empty());
}

// update.rs
#[test]
fn no_attention_sound_on_the_native_surface() {
    let mut state = DaemonState { notification_access: NotificationAccess::Unknown, ..DaemonState::default() };
    let effects = send(&mut state, 1, "a", Some("p1"), needs_permission());
    assert!(!effects.contains(&Effect::PlaySound));
    let mut cards = DaemonState::default();
    assert!(send(&mut cards, 1, "a", Some("p1"), needs_permission()).contains(&Effect::PlaySound));
}

#[test]
fn denied_access_moves_live_cards_to_the_panel() {
    let mut state = DaemonState { notification_access: NotificationAccess::Unknown, ..DaemonState::default() };
    needs(&mut state, 1, "a");
    update(&mut state, DaemonInput::NotificationAccess(NotificationAccess::Denied), EpochMs(2));
    assert_eq!(crate::view::view(&state, EpochMs(2)).surface, Surface::Cards);
    assert_eq!(crate::view::showing_cards(&state, EpochMs(2)).len(), 1);
}
```

Existing view tests that build `DaemonState::default()` stay on `Surface::Cards` and must pass unchanged.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd ~/crates && cargo test -p thumper-core`
Expected: compile errors naming `surface_for`, `NotificationAccess`, `Surface`.

- [ ] **Step 3: Implement**

- `native.rs`: the three enums and `surface_for`. Add `pub mod native;` to `lib.rs`.
- `state.rs`: `notification_access` field, doc line "How macOS answered the notification permission. Chooses the surface."
- `update.rs`: `DaemonInput::NotificationAccess(access)` sets the field. `OfferContext` gains `surface: Surface`. `offer_card` pushes `Effect::PlaySound` only when `surface == Surface::Cards`. Every `OfferContext` construction passes `surface_for(state.notification_access)`.
- `view.rs`: compute `surface` first. On `Surface::Native`, `Folded` cards join `showing`, the info cap is skipped, `finished_row` is empty, and `hidden_by_focus` does not apply (the dwell in `tick` still clears the card). On `Surface::Cards`, nothing changes.
- `actor.rs` `log_input` gets an arm for the new input (match must stay exhaustive). `panel.rs` test helper sets `surface: Surface::Cards`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd ~/crates && cargo test -p thumper-core && cargo test -p thumper-core --features ts && cargo clippy -p thumper-core --all-targets -- -D warnings`
Expected: PASS, no warnings.

- [ ] **Step 5: Commit**

```bash
config add crates/thumper-core/src/{lib,native,state,update,view}.rs tools/thumper/daemon/src/actor.rs tools/thumper/app/src/macos/panel.rs
config commit -m "thumper-core: choose native notifications or cards from notification access" -- crates/thumper-core/src/{lib,native,state,update,view}.rs tools/thumper/daemon/src/actor.rs tools/thumper/app/src/macos/panel.rs
```

---

### Task 2: Core system Focus state machine

**Files:**
- Create: `crates/thumper-core/src/system_focus.rs`
- Modify: `crates/thumper-core/src/lib.rs`, `state.rs`, `update.rs`, `tools/thumper/daemon/src/actor.rs` (exhaustive matches only)
- Test: inline in `system_focus.rs`, plus `crates/thumper-core/tests/properties.rs`

**Interfaces:**
- Consumes: `Surface`, `surface_for` (Task 1), `view::view`.
- Produces:
  - `pub const TRUSTED_CHECK_MS: i64 = 3_000; pub const FOCUS_POLL_MS: i64 = 15_000; pub const PROMPT_BACKOFF_MS: i64 = 1_800_000; pub const FAILED_RETRY_MS: i64 = 300_000;`
  - `pub enum SystemFocusCheck { Named(DisplayText), Empty, Failed(DisplayText), Unsupported }`
  - `pub enum FocusUnavailable { Unsupported, Failed(DisplayText) }`
  - `pub enum FocusReading { #[default] Unknown, Off, On { mode: DisplayText }, Unclear, Unavailable { reason: FocusUnavailable } }` (serde `tag = "type"`, snake_case)
  - `pub struct SystemFocusState { pub reading: FocusReading, pub checking_since: Option<EpochMs>, pub next_check_at: EpochMs, pub slow_in_a_row: u8, pub fresh: bool, pub missed: bool, pub ring_pending: bool }` (`Default`)
  - `pub fn held_by_focus(state: &DaemonState) -> bool`: access is `Denied`, the reading is not `Unavailable { .. }`, and not (`fresh` and reading `Off`). Spec 5.3a.
  - `pub(crate) fn live(state: &DaemonState, now: EpochMs) -> bool`: the surface is `Native` or access is `Denied`, and the view's cards before the Focus hold are not empty. `view.rs` exposes the unheld card list as `pub(crate) fn showing_cards(state, now)` for this.
  - `pub fn awaiting_permission(focus: &SystemFocusState, now: EpochMs) -> bool`: `checking_since` is set and `now.since(start) > TRUSTED_CHECK_MS`.
  - `pub(crate) fn on_tick(state: &mut DaemonState, now: EpochMs, effects: &mut Vec<Effect>)`
  - `pub(crate) fn on_checked(state: &mut DaemonState, check: SystemFocusCheck, now: EpochMs, effects: &mut Vec<Effect>)`
  - `DaemonState.system_focus: SystemFocusState`
  - `DaemonInput::SystemFocusChecked(SystemFocusCheck)`
  - `Effect::CheckSystemFocus`, `Effect::RepostNotifications`

Rules (spec 5.3, with the Review Focus fix):

- `view`: when `held_by_focus`, `cards` and `finished_row` are empty.
- `offer_card`: on `Cards` with `held_by_focus`, push no `PlaySound` and set `ring_pending = true` for an attention card.
- `on_tick`, at the end of `tick`: use `live(state, now)`. When `!live`, set `missed = false` and `fresh = false`. When `live` and either (`fresh` and the reading is `On` or `Unclear`) or `awaiting_permission`, set `missed = true`. Then emit `CheckSystemFocus` and set `checking_since = Some(now)` when `live`, `checking_since` is `None`, the reading is not `Unavailable { Unsupported }`, and `now >= next_check_at`.
- `on_checked`: `slow = checking_since.is_some_and(|start| now.since(start) > TRUSTED_CHECK_MS)`. Clear `checking_since`. Set `fresh = live` (same definition as in `on_tick`). `slow_in_a_row` = `slow_in_a_row + 1` (saturating) when slow and `Empty`, 0 for any other result.
  - `Named(mode)`: reading `On { mode }`.
  - `Empty` and not slow: reading `Off`. On `Native`, when `missed` and a card is live: emit `RepostNotifications`, set `missed = false`. When `ring_pending`: emit `PlaySound`, set `ring_pending = false`.
  - `Empty` and slow: reading `Unclear`.
  - `Failed(reason)`: reading `Unavailable { Failed(reason) }`, `next_check_at = now + FAILED_RETRY_MS`.
  - `Unsupported`: reading `Unavailable { Unsupported }`.
  - Otherwise `next_check_at = now + (if slow_in_a_row >= 2 { PROMPT_BACKOFF_MS } else { FOCUS_POLL_MS })`.

- [ ] **Step 1: Write the failing tests** (in `system_focus.rs`, using a helper `live_native(state)` that sets `notification_access: Unknown` and adds one attention card through `test_support::send`)

```rust
#[test] fn no_check_without_a_live_native_card()
// default state, tick at 1 → no CheckSystemFocus. Cards surface with a card → no CheckSystemFocus.

#[test] fn a_live_native_card_starts_one_check_and_no_second_while_it_runs()
// tick at 10 → [CheckSystemFocus], checking_since Some(10). Second card at 11, tick at 12 → no CheckSystemFocus.

#[test] fn a_fast_empty_check_reads_off_and_a_slow_one_reads_unclear()
// started at 10, checked Empty at 10 + 3_000 → Off. Restart, checked Empty at start + 3_001 → Unclear.

#[test] fn the_next_check_follows_the_table()
// fast Named at t → next_check_at t + 15_000. First slow → t + 15_000. Second slow in a row → t + 1_800_000.
// Failed("no shortcut") → t + 300_000, reading Unavailable{Failed}. Unsupported → no CheckSystemFocus on any later tick.

#[test] fn focus_on_then_off_reposts_once()
// check Named("Work"), tick (missed = true), check fast Empty → [RepostNotifications], missed false. Next fast Empty → no repost.

#[test] fn a_false_off_during_focus_then_on_then_off_reposts_twice()

#[test] fn the_first_fast_off_after_startup_does_not_repost()
// Review Focus 1: reading Unknown, card live, tick, fast Empty → no RepostNotifications.

#[test] fn a_stale_on_from_before_an_idle_gap_does_not_repost()
// Named("Work") with card a live; card a cleared; tick (fresh false); card b; tick; fast Empty → no RepostNotifications.

#[test] fn denied_cards_hide_during_focus_and_ring_once_when_it_ends()
// access Denied, attention card: no PlaySound, view empty, CheckSystemFocus on tick.
// Named("Work") → view empty. Fast Empty → view has the card, effects contain PlaySound once. Next fast Empty → no PlaySound.

#[test] fn denied_cards_with_focus_off_show_after_the_first_fast_check()

#[test] fn linux_cards_never_check_or_hold()
// access Unsupported (the default), attention card → PlaySound at once, view has the card, no CheckSystemFocus on any tick.

#[test] fn a_slow_named_result_resets_the_slow_count()
// slow Empty, slow Named, slow Empty → next_check_at uses FOCUS_POLL_MS each time; slow_in_a_row ends at 1.

#[test] fn a_check_awaiting_permission_counts_as_held()
// check started at 10, tick at 10 + 3_001 → missed true. Then Named("Do Not Disturb"), later fast Empty → RepostNotifications.

#[test] fn no_live_card_clears_missed_and_never_reposts()

#[test] fn a_card_arriving_mid_check_takes_the_check_result()
// Review Focus 2: card a, check starts; card b arrives; Named("Work"); tick; fast Empty → one RepostNotifications.

#[test] fn awaiting_permission_starts_after_the_trusted_limit()
// checking_since 10: at 3_010 false, at 3_011 true, with no check false.
```

Property test in `tests/properties.rs`: generate sequences of `{AddAttentionCard, Tick(advance_ms in 0..20_000), Checked(one of the four checks), Access(any NotificationAccess)}`. Assert after each step: when `checking_since` is `Some`, no later step emits `CheckSystemFocus` before a `Checked` step arrives.

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/crates && cargo test -p thumper-core system_focus`
Expected: compile errors naming `SystemFocusCheck` and `on_tick`.

- [ ] **Step 3: Implement** the module per the rules above. Wire `DaemonInput::SystemFocusChecked(check) => system_focus::on_checked(...)` in `update`, call `system_focus::on_tick` last in `tick`. Add `actor.rs` match arms: `log_input` logs the check at debug. `apply` gets placeholder arms that only log; Task 5 gives them behaviour.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/crates && cargo test -p thumper-core && cargo clippy -p thumper-core --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
config add crates/thumper-core/src/{lib,state,update,system_focus}.rs crates/thumper-core/tests/properties.rs tools/thumper/daemon/src/actor.rs
config commit -m "thumper-core: follow system Focus and repost held notifications when it ends" -- crates/thumper-core/src/{lib,state,update,system_focus}.rs crates/thumper-core/tests/properties.rs tools/thumper/daemon/src/actor.rs
```

---

### Task 3: Core native plan and status fields

**Files:**
- Modify: `crates/thumper-core/src/native.rs`, `status.rs`, `crates/thumper/src/doctor.rs` (test `report()` helper gains the fields)
- Test: inline in `native.rs`, `status.rs`

**Interfaces:**
- Consumes: `CardView`, `PanelViewModel` (view.rs), `FocusReading`, `awaiting_permission` (Task 2).
- Produces:
  - `pub struct NativeNotification { pub id: CardId, pub kind: Kind, pub thread: String, pub title: String, pub subtitle: Option<String>, pub body: String }`
  - `pub struct NativePost { pub notification: NativeNotification, pub sound: bool }`
  - `pub struct NativePlan { pub post: Vec<NativePost>, pub remove: Vec<CardId> }`
  - `pub fn notification_for(card: &CardView) -> NativeNotification`: `thread` and `title` = `location`, `subtitle` = `title`, `body` = `note` when present, else `body`, else `""`.
  - `pub const RUNG_LIMIT: usize = 512;`
  - `pub struct NativeLedger { pub posted: BTreeMap<CardId, NativeNotification>, rung: VecDeque<CardId> }` (`Default`), with `pub fn record(&mut self, plan: &NativePlan)`: inserts each post into `posted`, removes each removed id, pushes each id posted with sound onto `rung`, and drops the oldest past `RUNG_LIMIT`.
  - `pub fn native_plan(ledger: &NativeLedger, model: &PanelViewModel) -> NativePlan`: sound only for an attention card whose id is not in `posted` and not in `rung`.
  - `pub fn repost_plan(model: &PanelViewModel) -> NativePlan`
  - `pub struct NotificationStatus { pub surface: Surface, pub access: NotificationAccess }` (`Default`)
  - `pub struct SystemFocusStatus { pub reading: FocusReading, pub awaiting_permission: bool, pub slow_in_a_row: u8 }` (`Default`)
  - `StatusReport.notifications: NotificationStatus`, `StatusReport.system_focus: SystemFocusStatus`, both `#[serde(default)]`.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn a_new_attention_card_posts_with_sound_and_a_new_info_card_without()
#[test] fn a_changed_card_posts_again_without_sound()          // same id, note added
#[test] fn a_card_back_from_a_snooze_posts_without_sound()     // posted, removed, recorded, then in the model again
#[test] fn the_ledger_forgets_the_oldest_rung_id_past_the_limit() // RUNG_LIMIT + 1 rung ids → the first rings again
#[test] fn an_unchanged_card_posts_nothing()
#[test] fn a_card_gone_from_the_model_is_removed()
#[test] fn the_repost_plan_posts_every_card_without_sound_and_removes_nothing()
#[test] fn a_shared_screen_posts_an_empty_body()               // CardView.body None → ""
#[test] fn a_note_replaces_the_body()                          // note "Session ended"

// status.rs
#[test]
fn the_report_carries_surface_access_and_focus() {
    // state with access Allowed{Alert}, reading On{"Work"}, checking_since Some(10) → at now 5_000:
    // notifications == { surface: Native, access: Allowed{Alert} }, system_focus.awaiting_permission == true
}

#[test]
fn a_report_without_the_new_fields_still_decodes() {
    // serialize a report, remove "notifications" and "system_focus" from the JSON object,
    // decode → both fields equal their Default.
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/crates && cargo test -p thumper-core native status`
Expected: compile errors naming `native_plan`, `NotificationStatus`.

- [ ] **Step 3: Implement.** `native_plan` iterates the model's cards in model order, so posts keep newest-first order. The ledger is owned by the caller. The plan does not change it. The caller calls `record` after it applies the plan.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/crates && cargo test -p thumper-core && cargo test -p thumper && cargo clippy --all-targets -p thumper-core -p thumper -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit** `thumper-core: plan native notifications and report surface and Focus` with the three files.

---

### Task 4: Daemon Focus checker

**Files:**
- Create: `tools/thumper/daemon/src/system_focus.rs`
- Modify: `tools/thumper/daemon/src/lib.rs`, `services.rs`, `child.rs` (make `kill_group` `pub(crate)`)
- Test: `tools/thumper/daemon/tests/system_focus.rs` (new), inline `parse_check` tests

**Interfaces:**
- Consumes: `SystemFocusCheck` (Task 2).
- Produces:
  - `pub trait SystemFocusChecker: Send + Sync { fn check(&self) -> SystemFocusCheck; fn stop(&self); }` in `services.rs`. Doc: `check` blocks until the child exits, with no limit, so the caller runs it on its own thread. `stop` kills a running check's process group.
  - `pub struct NoSystemFocus;` whose `check` returns `Unsupported` and `stop` does nothing.
  - `pub const SHORTCUT_NAME: &str = "thumper-focus";`, `pub const SHORTCUTS_PROGRAM: &str = "/usr/bin/shortcuts";`
  - `pub struct ShortcutsFocusChecker` with `pub fn new(program: PathBuf) -> Self`. It runs `<program> run thumper-focus` with stdin null, stdout and stderr piped, `process_group(0)`, and keeps the pid in a `Mutex<Option<u32>>` while it runs.
  - `pub fn parse_check(success: bool, stdout: &[u8], stderr: &[u8]) -> SystemFocusCheck`: success and trimmed stdout not empty → `Named`; success and empty → `Empty`; not success → `Failed` with the first non-empty stderr line, or `"exit <code>"` when stderr is empty. A spawn error → `Failed(error text)`.

- [ ] **Step 1: Write the failing tests**

```rust
// inline
#[test] fn parse_check_reads_named_empty_and_failed()
// (true, b"Do Not Disturb", b"") → Named("Do Not Disturb"); (true, b"\n", b"") → Empty;
// (false, b"", b"Error: The shortcut could not be found.\nmore") → Failed("Error: The shortcut could not be found.")

// tests/system_focus.rs, a stand-in script written like support::tmux_stub, with the same warm-up exec
#[test] fn the_checker_reads_a_named_focus()            // script: echo Work
#[test] fn the_checker_reads_no_focus()                 // script: exit 0
#[test] fn the_checker_reports_a_failure_with_stderr()  // script: echo nope >&2; exit 1
#[test] fn the_checker_passes_run_and_the_shortcut_name() // script writes "$@" to a file → "run thumper-focus"
#[test] fn stop_kills_a_waiting_check_and_its_children()
// Review Focus 5: script: sleep 600 & echo $! > "$DIR/child"; wait. Start check on a thread, wait for the child file,
// call stop, join the thread within 2 s, the result is Failed, and `kill -0 <child pid>` fails.
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/tools/thumper && cargo test -p thumper-daemon --test system_focus`
Expected: compile errors naming `ShortcutsFocusChecker`.

- [ ] **Step 3: Implement.** Do not use `run_bounded`: it kills on a deadline, which jams Shortcuts (spec 5.3). Use `Command::spawn` and `wait_with_output`. Clear the stored pid after the wait returns.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/tools/thumper && cargo test -p thumper-daemon && cargo clippy -p thumper-daemon --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit** `thumper-daemon: read system Focus through the thumper-focus shortcut`.

---

### Task 5: Daemon actor wiring

**Files:**
- Modify: `tools/thumper/daemon/src/actor.rs`, `services.rs`, `tools/thumper/daemon/tests/support/mod.rs`, `tools/thumper/app/src/macos/mod.rs` (pass `NoSystemFocus` until Task 6), `tools/thumper/app/src/macos/panel.rs` (`repost` does nothing: the panel never hides cards for Focus)
- Test: `tools/thumper/daemon/tests/daemon.rs`

**Interfaces:**
- Consumes: Tasks 2 and 4.
- Produces:
  - `ToastPresenter::repost(&self, view: &PanelViewModel)`, required on every implementation. `NoPresenter` does nothing. `RecordingPresenter` records reposts and exposes `fn reposts(&self) -> usize` and `fn wait_for_reposts(&self, count: usize)` (3 s limit, like `wait_for`).
  - `Services.system_focus: Arc<dyn SystemFocusChecker>`
  - `DaemonHandle::report_notification_access(&self, access: NotificationAccess)`
  - `DaemonSetup.system_focus: Arc<dyn SystemFocusChecker>`, default `NoSystemFocus`.

Behaviour:
- `Effect::CheckSystemFocus`: spawn a named std thread `thumper-focus-check` that calls `services.system_focus.check()` and sends `DaemonInput::SystemFocusChecked`. `run_actor` takes an `mpsc::UnboundedSender<ActorMessage>` for this. A spawn failure is logged and answered at once with `Failed("the check thread did not start")`, so `checking_since` never sticks.
- `Effect::RepostNotifications`: `apply` returns whether any arrived. After `view`, present when `Shown` differs, then call `presenter.repost(&model)` when a repost arrived.
- `Shown` compares `surface` too.
- `Daemon` keeps an `Arc<dyn SystemFocusChecker>`. `Daemon::stop` calls `stop()` on it before it waits for the actor.

- [ ] **Step 1: Write the failing test**

```rust
#[tokio::test(flavor = "multi_thread")]
async fn focus_ending_reposts_the_held_card_once() {
    // ScriptedFocus: a checker that answers from a queue [Named("Work"), Empty, Empty...] and counts calls.
    // Setup: access reported Unknown through daemon.handle().report_notification_access, one attention card sent.
    // Expect: presenter.wait_for_reposts(1); reposts() stays 1 after 500 ms more; checker calls >= 2.
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_stops_a_check_that_waits() {
    // A checker whose check blocks on a Condvar until stop() is called. Send one card on the native surface,
    // wait until check() was entered, then daemon.stop() finishes within 8 s and stop() was called once.
}
```

The test clock is fixed (`DaemonSetup::default`). Give these tests a clock that advances: an `AtomicI64` the test steps by `FOCUS_POLL_MS + 1` before each expected check, so the 15 s poll runs in test time.

- [ ] **Step 2: Run to verify it fails**

Run: `cd ~/tools/thumper && cargo test -p thumper-daemon --test daemon focus_ending`
Expected: compile errors naming `report_notification_access` and `repost`.

- [ ] **Step 3: Implement** per the behaviour list.

- [ ] **Step 4: Run to verify it passes**

Run: `cd ~/tools/thumper && cargo test -p thumper-daemon && cargo build -p thumperd && cargo clippy --workspace --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit** `thumper-daemon: run Focus checks off the actor and repost when Focus ends`.

---

### Task 6: macOS native notifier

**Files:**
- Create: `tools/thumper/app/src/macos/notifications.rs`, `tools/thumper/app/src/macos/presenter.rs`
- Modify: `tools/thumper/app/Cargo.toml`, `tools/thumper/Cargo.lock`, `tools/thumper/app/src/macos/mod.rs`
- Test: inline pure tests in both new files

**Interfaces:**
- Consumes: `native_plan`, `repost_plan`, `NativeNotification`, `NotificationAccess`, `AlertStyle` (Tasks 1, 3), `DaemonHandle` (Task 5), `ShortcutsFocusChecker` (Task 4).
- Produces:
  - `pub struct NativeNotifier` with `pub fn new() -> Self`, `pub fn clear(&self)`, and `ToastPresenter`. It holds `Mutex<NativeLedger>` and calls `record` after each plan.
  - `pub fn install_delegate(daemon: DaemonHandle)`: defines the delegate class with `define_class!` and an ivar holding the `DaemonHandle`, sets it on the current center, registers category `agent` with no actions and `CustomDismissAction`, and leaks the delegate for the process life (the center holds it weakly).
  - `pub fn response_intent(identifier: &str, action: &str) -> Option<UiIntent>`: pure. `CardId::parse(identifier)` failing → `None` (log at the caller). `action == "com.apple.UNNotificationDefaultActionIdentifier"` → `Clicked`. `action == "com.apple.UNNotificationDismissActionIdentifier"` → `Closed`. Any other action → `None`.
  - `pub fn access_from(status: UNAuthorizationStatus, style: UNAlertStyle) -> NotificationAccess`: pure. `NotDetermined` → `NotAsked`, `Denied` → `Denied`, `Authorized`, `Provisional`, `Ephemeral` → `Allowed { style }` with `UNAlertStyle::None/Banner/Alert` → `AlertStyle::None/Banner/Alert`.
  - `pub fn start_settings_poll(daemon: DaemonHandle)`: a named thread that every 30 s calls `getNotificationSettingsWithCompletionHandler`, maps with `access_from`, sends `report_notification_access`, and on the first `NotAsked` calls `requestAuthorizationWithOptions_completionHandler(Alert | Sound)` once.
  - `pub struct MacPresenter { native: NativeNotifier, panel: PanelPresenter }`: `present` on `Native` calls `panel.present(&without_cards(model))` then `native.present(model)`. On `Cards` it calls `native.clear()` then `panel.present(model)`. `repost` on `Native` applies `repost_plan`. On `Cards` it does nothing.
  - `pub fn without_cards(model: &PanelViewModel) -> PanelViewModel`: pure, same revision and surface, empty cards and finished row.

Notification content per post: title, subtitle when present, body, thread identifier, category `agent`, interruption level active, sound `UNNotificationSound::defaultSound()` only when `sound`, request identifier `id.as_str()`, no trigger. Remove with `removeDeliveredNotificationsWithIdentifiers`. `clear` removes every id in the map and empties it. The delegate's `willPresent` completes with `Banner | List | Sound`.

Wiring in `mod.rs` setup, in order: `DndStore::save(&Dnd::Off)` (log an error, do not stop), `removeAllDeliveredNotifications`, build `Services` with `presenter: MacPresenter` and `system_focus: ShortcutsFocusChecker::new(SHORTCUTS_PROGRAM.into())`, start the daemon, `install_delegate(daemon.handle())`, `start_settings_poll(daemon.handle())`.

Cargo: add under `[target.'cfg(target_os = "macos")'.dependencies]`: `objc2-user-notifications = "=0.3.2"`, `block2 = "=0.6.2"`. Both files carry `#![allow(unsafe_code)] // define_class! and completion blocks need unsafe; see probe E.` only where the unsafe code is, as `panel.rs` does.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn a_default_click_jumps_and_a_dismiss_closes()
#[test] fn an_identifier_that_is_not_a_card_id_is_dropped()   // Review Focus 4: "probe|%3", "" → None
#[test] fn other_actions_are_ignored()
#[test] fn settings_map_to_notification_access()               // every UNAuthorizationStatus × the three styles
#[test] fn the_panel_gets_an_empty_model_on_the_native_surface() // without_cards keeps revision and surface
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/tools/thumper && cargo test -p thumperd`
Expected: compile errors naming `response_intent`.

- [ ] **Step 3: Implement.** The probe source at the end of this plan's spec evidence (probe E, `UNUserNotificationCenterDelegate` and the `RcBlock` handlers) shows the objc2 calls that work with these pinned versions. Unit tests must not touch `UNUserNotificationCenter`: it needs a bundle and aborts in a bare test binary.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/tools/thumper && cargo test -p thumperd && cargo clippy --workspace --all-targets -- -D warnings && cargo deny check`
Expected: PASS.

- [ ] **Step 5: Commit** `thumperd: post native notifications on macOS and fall back to cards when denied`.

---

### Task 7: CLI dnd, status and doctor

**Files:**
- Modify: `crates/thumper/src/invocation.rs`, `context.rs`, `render.rs`, `doctor.rs`, `main.rs`
- Test: inline tests in those files

**Interfaces:**
- Consumes: `StatusReport.notifications`, `StatusReport.system_focus` (Task 3).
- Produces:
  - `Inputs.platform: Platform`, set by `context::gather` from `Platform::current()`.
  - `Output::SystemFocus`, a query output like `Output::DndStatus` (`is_query` true).
  - `pub const MAC_DND_MESSAGE: &str = "on macOS thumper follows system Focus: turn Focus on or off in Control Center";`
  - `pub fn system_focus_output(delivery: &Delivery) -> Printed` in `render.rs`.
  - `pub fn focus_text(status: &SystemFocusStatus) -> String`: `on (Work)`, `off`, `unknown`, `waiting for the Shortcuts permission prompt` (when `awaiting_permission`, before the reading), `unclear: Shortcuts got no Always Allow`, `unavailable: <reason>`, `unavailable: not supported here`.
  - `pub fn notifications_text(status: &NotificationStatus) -> String`: `native, alerts`, `native, banners`, `native, no alerts`, `native, permission not answered yet`, `cards: permission denied`, `cards`.
  - `pub const SIGNED_SHORTCUT_EXPIRES: &str = "2027-11-16T20:04:16Z";`, `pub const SIGNED_SHORTCUT_EXPIRES_MS: i64 = 1_826_395_456_000;`, `const SIGNATURE_WARN_DAYS: i64 = 30;` in `doctor.rs`.
  - `DoctorFacts.now: EpochMs`.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn dnd_on_and_off_are_usage_errors_on_macos()
// Inputs { platform: MacOs, .. }: On and Off → exit Usage, no request, stderr == MAC_DND_MESSAGE.
#[test] fn dnd_status_on_macos_queries_system_focus()       // Output::SystemFocus
#[test] fn dnd_on_linux_is_unchanged()                      // the existing three cases with platform Linux
#[test] fn focus_text_covers_every_reading()
#[test] fn notifications_text_covers_every_access()
#[test] fn status_text_shows_the_notification_and_focus_lines()
// lines 3 and 4 after "do-not-disturb": "notifications: native, alerts", "system focus: on (Work)"

// doctor.rs, from healthy() with struct-update overrides; Linux facts get none of the three checks
#[test] fn notifications_check_passes_alerts_warns_banners_none_and_unanswered_and_fails_denied()
#[test] fn focus_shortcut_check_rows()
// Off/On/Unknown → Pass; awaiting_permission → Warn "click Always Allow in the Shortcuts prompt";
// Unclear or slow_in_a_row >= 2 → Warn containing "shortcuts run thumper-focus" and "or the Mac was busy";
// Unavailable{Failed} → Fail containing "open ~/Applications/thumperd.app/Contents/Resources/thumper-focus.shortcut"
#[test] fn the_signature_check_warns_thirty_days_before_expiry_and_fails_after()
// now = expiry - 31 days → Pass; expiry - 30 days → Warn with "2027-11-16" and "bun scripts/sign-focus-shortcut.ts"; expiry + 1 → Fail with "new installs can fail"
```

The doctor detail strings are the exact text in spec 5.5.

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/crates && cargo test -p thumper`
Expected: compile errors naming `platform`, `Output::SystemFocus`.

- [ ] **Step 3: Implement.** `main.rs` routes `Output::SystemFocus` to `render::system_focus_output`, the same way it routes `DndStatus`. The three doctor checks run only when `facts.platform == Platform::MacOs` and the status report is `Ok`, and they sit after `tools_check`.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/crates && cargo test -p thumper && cargo clippy -p thumper --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit** `thumper: report native notifications and system Focus; retire dnd on macOS`.

---

### Task 8: The shortcut, signing, install, and icon

**Files:**
- Create: `tools/thumper/app/resources/thumper-focus.plist`, `thumper-focus.shortcut`, `thumper-focus.signature.json`, `tools/thumper/scripts/focus-shortcut.ts`, `tools/thumper/scripts/sign-focus-shortcut.ts`, `tools/thumper/tests/focus-shortcut.test.ts`
- Modify: `tools/thumper/scripts/install-plan.ts`, `install.ts`, `tools/thumper/tests/install-plan.test.ts`, `docs/superpowers/specs/2026-10-15-agent-notify-design.md` (one line under its title: `Amended by docs/superpowers/specs/2026-10-23-thumper-native-notifications-design.md for macOS notifications, Focus and dnd.`)

**Interfaces:**
- Consumes: `SHORTCUT_NAME` in `tools/thumper/daemon/src/system_focus.rs` (Task 4), `SIGNED_SHORTCUT_EXPIRES` in `crates/thumper/src/doctor.rs` (Task 7).
- Produces (`focus-shortcut.ts`):
  - `export const SHORTCUT_NAME = "thumper-focus";`
  - `export function signingHeader(bytes: Uint8Array): Uint8Array`: checks the magic `AEA1`, reads the little-endian `u32` size at offset 8, returns the plist bytes at offset 12. Throws with the reason on a bad magic or a size past the end.
  - `export function leafCertificate(headerPlistPath: string): Uint8Array`: `plutil -extract SigningCertificateChain.0 raw -o - <path>` decoded from base64.
  - `export function notAfter(der: Uint8Array): Date` with `node:crypto` `X509Certificate`.
  - `export function signedActions(signedPath: string, workDir: string): string[]`: writes the leaf public key as PEM, runs `aea decrypt -i <signed> -o <work>/body.aar -sign-pub <pem>`, `aa extract -i <work>/body.aar -d <work>/body`, reads `Shortcut.wflow` with `plutil -convert json -o -`, returns every `WFWorkflowActionIdentifier`.
- `install-plan.ts`: `InstallPlan` gains `resourcesDir` (`<appDir>/Contents/Resources`), `shortcutPath` (`<resourcesDir>/thumper-focus.shortcut`), `iconPath` (`<resourcesDir>/thumperd.icns`). `renderInfoPlist` adds `CFBundleIconFile` = `thumperd`.

The resource files come from the signing already done on 2026-10-23: copy `/private/tmp/claude-501/-Users-austin/559c438e-9b89-46ca-b7e5-abab230396fe/scratchpad/native-notify-spike/sign/tf.plist` to `thumper-focus.plist` and `thumper-focus.signed.shortcut` to `thumper-focus.shortcut`. When the scratchpad is gone, run `bun scripts/sign-focus-shortcut.ts` instead, on a Mac signed into iCloud. The JSON is `{ "not_after": "2027-11-16T20:04:16Z" }`.

- [ ] **Step 1: Write the failing tests**

```ts
test("the header reader refuses a file that is not AEA1", ...);        // pure, every platform
test("the header reader refuses a size past the end", ...);
test.skipIf(process.platform !== "darwin")("the signed shortcut holds exactly the Get Current Focus action", () => {
  expect(signedActions(SIGNED, tmp)).toEqual(["is.workflow.actions.dnd.getfocus"]);
});
test.skipIf(process.platform !== "darwin")("the expiry record matches the signing certificate", () => {
  expect(notAfter(leafCertificate(headerFile)).toISOString()).toBe(new Date(record.not_after).toISOString());
});
test("the CLI's expiry constant matches the expiry record", ...);       // regex on crates/thumper/src/doctor.rs, like the LAUNCHD_LABEL test
test("the shortcut name matches the daemon's", ...);                   // regex on tools/thumper/daemon/src/system_focus.rs
test("the plan puts the shortcut and the icon in the bundle's Resources", ...);
test("the Info.plist names the icon", ...);
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd ~/tools/thumper && bun test`
Expected: FAIL, `focus-shortcut.ts` not found.

- [ ] **Step 3: Implement**

- `focus-shortcut.ts` per the interface.
- `sign-focus-shortcut.ts`: `plutil -convert binary1` the source to a temp file named `thumper-focus.shortcut`, `shortcuts sign --mode anyone --input <tmp> --output <resource>`, then write the JSON from `notAfter(leafCertificate(...))`. Print the new date and the reminder to update `SIGNED_SHORTCUT_EXPIRES` and `SIGNED_SHORTCUT_EXPIRES_MS`. The test in step 1 fails until they match.
- `install.ts`, inside `install` before `codesign`: `mkdir` resources, copy the signed shortcut, build the icon (`sips -z <n> <n>` for 16, 32, 64, 128 and the `@2x` names up to 128 into a temp `.iconset`, then `iconutil -c icns -o <iconPath>`). After `reload`, when launchd is managed and no line of `shortcuts list` equals `thumper-focus`, run `open <shortcutPath>` and print `thumper install: click "Add Shortcut" in the Shortcuts window`. A failure of `shortcuts list` prints a warning and does not stop the install.

- [ ] **Step 4: Run to verify they pass**

Run: `cd ~/tools/thumper && bun test && bunx tsc --noEmit -p .` (use the project's typecheck script if `package.json` names one)
Expected: PASS.

- [ ] **Step 5: Run the leak check on the staged files, then commit**

```bash
config add tools/thumper/app/resources tools/thumper/scripts/{focus-shortcut,sign-focus-shortcut,install-plan,install}.ts tools/thumper/tests/{focus-shortcut,install-plan}.test.ts docs/superpowers/specs/2026-10-15-agent-notify-design.md
config commit -m "thumper: ship the signed thumper-focus shortcut and install it once" -- <same paths>
```

---

### Task 9: Manual verification on the user's Mac

This changes the live setup (`config build --tools` restarts the running daemon). Ask the user before step 1.

- [ ] **Step 1:** `config build --tools`. The Shortcuts window opens once. The user clicks "Add Shortcut". `shortcuts list` shows `thumper-focus`.
- [ ] **Step 2:** The first notification shows the macOS permission prompt. The user clicks Allow, then sets System Settings > Notifications > thumperd > Alert style to Persistent. `thumper status` shows `notifications: native, alerts`.
- [ ] **Step 3:** Turn on Do Not Disturb. Make an agent finish a turn. No banner shows. The "Allow thumper-focus to output 1 focus?" prompt shows (this answers spec 7.5 step 2: the prompt appears for a check from the LaunchAgent). The user clicks "Always Allow". `thumper status` shows `system focus: on (Do Not Disturb)`.
- [ ] **Step 4:** Turn off Do Not Disturb. Within 15 s the notification shows as a banner.
- [ ] **Step 5:** Click it. tmux selects the agent's pane, and the notification leaves Notification Center.
- [ ] **Step 6:** `thumper doctor` passes `notifications`, `focus shortcut`, and `focus shortcut signature`.
- [ ] **Step 7:** Record each result in the plan's ledger. A failure goes back to the owning task.
