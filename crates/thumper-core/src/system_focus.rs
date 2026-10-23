//! System Focus: when to check it, what each check result means, and when
//! held notifications post again. Spec sections 5.3 and 5.3a.

use serde::{Deserialize, Serialize};

use crate::native::{NotificationAccess, Surface, surface_for};
use crate::state::DaemonState;
use crate::update::Effect;
use crate::view::showing_cards;
use crate::{DisplayText, EpochMs};

/// A check that took longer than this waited on a permission prompt.
pub const TRUSTED_CHECK_MS: i64 = 3_000;
/// The time between checks while a card is live.
pub const FOCUS_POLL_MS: i64 = 15_000;
/// The time before the next check after two slow empty checks in a row.
pub const PROMPT_BACKOFF_MS: i64 = 1_800_000;
/// The time before the next check after a failed check.
pub const FAILED_RETRY_MS: i64 = 300_000;

/// What one run of the Focus checker returned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SystemFocusCheck {
    /// A Focus mode is on.
    Named(DisplayText),
    /// The checker printed nothing.
    Empty,
    /// The checker did not run to a clean exit.
    Failed(DisplayText),
    /// This platform has no checker.
    Unsupported,
}

/// Why no Focus reading is possible.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FocusUnavailable {
    /// This platform has no checker.
    Unsupported,
    /// The last check failed.
    Failed(DisplayText),
}

/// What thumper knows about system Focus.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FocusReading {
    /// No check finished yet.
    #[default]
    Unknown,
    /// A fast, empty check.
    Off,
    /// A check named a mode.
    On {
        /// The mode.
        mode: DisplayText,
    },
    /// A slow, empty check: the user refused the prompt, or Focus ended while it waited.
    Unclear,
    /// No reading is possible.
    Unavailable {
        /// Why.
        reason: FocusUnavailable,
    },
}

/// The Focus checks and what they found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemFocusState {
    /// The latest reading.
    pub reading: FocusReading,
    /// When the check in flight started. At most one check runs.
    pub checking_since: Option<EpochMs>,
    /// The earliest time the next check can start.
    pub next_check_at: EpochMs,
    /// Slow empty results in a row.
    pub slow_in_a_row: u8,
    /// True when the reading came from a check that finished while a card was live.
    pub fresh: bool,
    /// True when Focus held a live notification back since the last repost.
    pub missed: bool,
    /// True when Focus held back the sound of a panel card.
    pub ring_pending: bool,
}

impl Default for SystemFocusState {
    fn default() -> Self {
        SystemFocusState {
            reading: FocusReading::Unknown,
            checking_since: None,
            next_check_at: EpochMs(0),
            slow_in_a_row: 0,
            fresh: false,
            missed: false,
            ring_pending: false,
        }
    }
}

/// True while the card panel hides its cards because system Focus is on, or
/// may be on. Only a fresh `Off` lets the panel show. Spec 5.3a.
#[must_use]
pub fn held_by_focus(state: &DaemonState) -> bool {
    let focus = &state.system_focus;
    state.notification_access == NotificationAccess::Denied
        && !matches!(focus.reading, FocusReading::Unavailable { .. })
        && !(focus.fresh && focus.reading == FocusReading::Off)
}

/// True when the in-flight check has run past [`TRUSTED_CHECK_MS`], so a
/// permission prompt is on screen.
#[must_use]
pub fn awaiting_permission(focus: &SystemFocusState, now: EpochMs) -> bool {
    focus.checking_since.is_some_and(|start| now.since(start) > TRUSTED_CHECK_MS)
}

/// True when Focus decides what the user sees and a card is live. Held
/// cards count, so a held card keeps the checks running.
pub(crate) fn live(state: &DaemonState, now: EpochMs) -> bool {
    let follows_focus = surface_for(state.notification_access) == Surface::Native || state.notification_access == NotificationAccess::Denied;
    follows_focus && !showing_cards(state, now).is_empty()
}

/// Runs at the end of every tick: tracks held notifications and starts a check when one is due.
pub(crate) fn on_tick(state: &mut DaemonState, now: EpochMs, effects: &mut Vec<Effect>) {
    let live = live(state, now);
    let native = surface_for(state.notification_access) == Surface::Native;
    let focus = &mut state.system_focus;
    if !live {
        focus.missed = false;
        focus.fresh = false;
        focus.ring_pending = false;
        if !waits_out_a_retry(focus) {
            focus.next_check_at = now;
        }
    } else if native && ((focus.fresh && matches!(focus.reading, FocusReading::On { .. } | FocusReading::Unclear)) || awaiting_permission(focus, now)) {
        focus.missed = true;
    }
    let unsupported = focus.reading == FocusReading::Unavailable { reason: FocusUnavailable::Unsupported };
    if live && focus.checking_since.is_none() && !unsupported && now >= focus.next_check_at {
        focus.checking_since = Some(now);
        effects.push(Effect::CheckSystemFocus);
    }
}

/// The prompt backoff and the failed retry hold even when no card is live.
fn waits_out_a_retry(focus: &SystemFocusState) -> bool {
    focus.slow_in_a_row >= 2 || matches!(focus.reading, FocusReading::Unavailable { reason: FocusUnavailable::Failed(_) })
}

/// Reads one check result. A result with no check in flight has no start
/// time to measure, so it is ignored.
pub(crate) fn on_checked(state: &mut DaemonState, check: SystemFocusCheck, now: EpochMs, effects: &mut Vec<Effect>) {
    let Some(start) = state.system_focus.checking_since else { return };
    let live = live(state, now);
    let surface = surface_for(state.notification_access);
    let focus = &mut state.system_focus;
    let slow = now.since(start) > TRUSTED_CHECK_MS;
    focus.checking_since = None;
    focus.fresh = live;
    focus.slow_in_a_row = if slow && check == SystemFocusCheck::Empty { focus.slow_in_a_row.saturating_add(1) } else { 0 };
    let poll = if focus.slow_in_a_row >= 2 { PROMPT_BACKOFF_MS } else { FOCUS_POLL_MS };
    let (reading, wait_ms) = match check {
        SystemFocusCheck::Named(mode) => (FocusReading::On { mode }, Some(poll)),
        SystemFocusCheck::Empty if slow => (FocusReading::Unclear, Some(poll)),
        SystemFocusCheck::Empty => (FocusReading::Off, Some(poll)),
        SystemFocusCheck::Failed(reason) => (FocusReading::Unavailable { reason: FocusUnavailable::Failed(reason) }, Some(FAILED_RETRY_MS)),
        SystemFocusCheck::Unsupported => (FocusReading::Unavailable { reason: FocusUnavailable::Unsupported }, None),
    };
    focus.reading = reading;
    if let Some(wait_ms) = wait_ms {
        focus.next_check_at = now.plus_ms(wait_ms);
    }
    if surface == Surface::Native && focus.reading == FocusReading::Off && focus.missed && live {
        focus.missed = false;
        effects.push(Effect::RepostNotifications);
    }
    if state.system_focus.ring_pending && !held_by_focus(state) {
        state.system_focus.ring_pending = false;
        if surface == Surface::Cards && live {
            state.last_sound_at = Some(now);
            effects.push(Effect::PlaySound);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{card, send};
    use crate::state::InfoLifetime;
    use crate::update::{DaemonInput, Effect, FocusOutcome, HOVER_GRACE_MS, SOUND_GAP_MS, update};
    use crate::view::view;
    use crate::wire::{AgentEvent, InputReason, Kind};

    const FAST: i64 = 300;
    const SLOW: i64 = TRUSTED_CHECK_MS + 1;

    fn attention(state: &mut DaemonState, number: i64, name: &str) -> Vec<Effect> {
        send(state, number, name, Some("p1"), AgentEvent::NeedsInput { reason: InputReason::Permission, message: DisplayText::new("Allow?") })
    }

    fn with_access(access: NotificationAccess) -> DaemonState {
        DaemonState { notification_access: access, ..DaemonState::default() }
    }

    fn live_native() -> DaemonState {
        let mut state = with_access(NotificationAccess::Unknown);
        attention(&mut state, 1, "a");
        state
    }

    fn tick(state: &mut DaemonState, now: i64) -> Vec<Effect> {
        update(state, DaemonInput::Tick, EpochMs(now))
    }

    fn checked(state: &mut DaemonState, check: SystemFocusCheck, now: i64) -> Vec<Effect> {
        update(state, DaemonInput::SystemFocusChecked(check), EpochMs(now))
    }

    /// Ticks at `start`, which must start a check, and delivers `check` `took` ms later.
    fn check_at(state: &mut DaemonState, start: i64, took: i64, check: SystemFocusCheck) -> Vec<Effect> {
        assert!(tick(state, start).contains(&Effect::CheckSystemFocus), "a check starts at {start}");
        checked(state, check, start + took)
    }

    fn check_when_due(state: &mut DaemonState, took: i64, check: SystemFocusCheck) -> Vec<Effect> {
        let start = next_check(state);
        check_at(state, start, took, check)
    }

    fn next_check(state: &DaemonState) -> i64 {
        state.system_focus.next_check_at.0
    }

    fn named(mode: &str) -> SystemFocusCheck {
        SystemFocusCheck::Named(DisplayText::new(mode))
    }

    fn count(effects: &[Effect], wanted: &Effect) -> usize {
        effects.iter().filter(|effect| *effect == wanted).count()
    }

    fn handle(state: &mut DaemonState, name: &str, now: i64) {
        let card_id = card(state, name).map(|shown| shown.id.clone()).expect("a card");
        update(state, DaemonInput::FocusOutcome { card: card_id, outcome: FocusOutcome::Done }, EpochMs(now));
    }

    #[test]
    fn no_check_without_a_live_native_card() {
        let mut empty = with_access(NotificationAccess::Unknown);
        assert!(!tick(&mut empty, 1).contains(&Effect::CheckSystemFocus));
        let mut cards = DaemonState::default();
        attention(&mut cards, 1, "a");
        assert!(!tick(&mut cards, 2).contains(&Effect::CheckSystemFocus));
    }

    #[test]
    fn a_live_native_card_starts_one_check_and_no_second_while_it_runs() {
        let mut state = live_native();
        assert_eq!(tick(&mut state, 10), vec![Effect::CheckSystemFocus]);
        assert_eq!(state.system_focus.checking_since, Some(EpochMs(10)));
        attention(&mut state, 11, "b");
        assert!(!tick(&mut state, 12).contains(&Effect::CheckSystemFocus));
        assert!(!tick(&mut state, 10 + FOCUS_POLL_MS * 10).contains(&Effect::CheckSystemFocus));
    }

    #[test]
    fn a_fast_empty_check_reads_off_and_a_slow_one_reads_unclear() {
        let mut state = live_native();
        check_at(&mut state, 10, TRUSTED_CHECK_MS, SystemFocusCheck::Empty);
        assert_eq!(state.system_focus.reading, FocusReading::Off);
        assert_eq!(state.system_focus.checking_since, None);
        let start = next_check(&state);
        check_at(&mut state, start, SLOW, SystemFocusCheck::Empty);
        assert_eq!(state.system_focus.reading, FocusReading::Unclear);
    }

    #[test]
    fn the_next_check_follows_the_table() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, named("Work"));
        assert_eq!(next_check(&state), 10 + FAST + FOCUS_POLL_MS);

        let first_slow = next_check(&state);
        check_at(&mut state, first_slow, SLOW, SystemFocusCheck::Empty);
        assert_eq!(next_check(&state), first_slow + SLOW + FOCUS_POLL_MS);

        let second_slow = next_check(&state);
        check_at(&mut state, second_slow, SLOW, SystemFocusCheck::Empty);
        assert_eq!(next_check(&state), second_slow + SLOW + PROMPT_BACKOFF_MS);

        let failed = next_check(&state);
        check_at(&mut state, failed, FAST, SystemFocusCheck::Failed(DisplayText::new("no shortcut")));
        assert_eq!(next_check(&state), failed + FAST + FAILED_RETRY_MS);
        assert_eq!(state.system_focus.reading, FocusReading::Unavailable { reason: FocusUnavailable::Failed(DisplayText::new("no shortcut")) });

        let unsupported = next_check(&state);
        check_at(&mut state, unsupported, FAST, SystemFocusCheck::Unsupported);
        assert_eq!(state.system_focus.reading, FocusReading::Unavailable { reason: FocusUnavailable::Unsupported });
        for later in [1, PROMPT_BACKOFF_MS, PROMPT_BACKOFF_MS * 10] {
            assert!(!tick(&mut state, unsupported + FAST + later).contains(&Effect::CheckSystemFocus), "{later}");
        }
    }

    #[test]
    fn focus_on_then_off_reposts_once() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, named("Work"));
        tick(&mut state, 400);
        assert!(state.system_focus.missed);
        let off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::RepostNotifications), 1);
        assert!(!state.system_focus.missed);
        let still_off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&still_off, &Effect::RepostNotifications), 0);
    }

    #[test]
    fn a_false_off_during_focus_then_on_then_off_reposts_twice() {
        let mut state = live_native();
        let mut effects = check_at(&mut state, 10, FAST, named("Work"));
        for check in [SystemFocusCheck::Empty, named("Work"), SystemFocusCheck::Empty] {
            effects.extend(check_when_due(&mut state, FAST, check));
        }
        assert_eq!(count(&effects, &Effect::RepostNotifications), 2);
    }

    #[test]
    fn the_first_fast_off_after_startup_does_not_repost() {
        let mut state = live_native();
        assert!(tick(&mut state, 10).contains(&Effect::CheckSystemFocus));
        tick(&mut state, 20);
        assert!(!state.system_focus.missed, "an Unknown reading holds nothing");
        let off = checked(&mut state, SystemFocusCheck::Empty, 10 + FAST);
        assert_eq!(count(&off, &Effect::RepostNotifications), 0);
    }

    #[test]
    fn a_stale_on_from_before_an_idle_gap_does_not_repost() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, named("Work"));
        handle(&mut state, "a", 400);
        tick(&mut state, 500);
        assert!(!state.system_focus.fresh);
        attention(&mut state, 600, "b");
        let off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::RepostNotifications), 0);
    }

    #[test]
    fn a_result_that_arrives_with_no_live_card_is_stale() {
        let mut state = live_native();
        assert!(tick(&mut state, 10).contains(&Effect::CheckSystemFocus));
        handle(&mut state, "a", 11);
        checked(&mut state, named("Work"), 10 + FAST);
        assert!(!state.system_focus.fresh);
        attention(&mut state, 10 + FAST + 1, "b");
        tick(&mut state, 10 + FAST + 2);
        assert!(!state.system_focus.missed, "a stale On holds nothing");
    }

    #[test]
    fn a_stale_off_holds_the_next_denied_card_until_a_fresh_check() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        check_at(&mut state, 10, FAST, SystemFocusCheck::Empty);
        handle(&mut state, "a", 400);
        tick(&mut state, 500);
        let later = 500 + SOUND_GAP_MS;
        assert!(!attention(&mut state, later, "b").contains(&Effect::PlaySound));
        assert!(view(&state, EpochMs(later)).cards.is_empty());
        let off = check_at(&mut state, later + 1, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::PlaySound), 1);
        assert_eq!(view(&state, EpochMs(later + 1 + FAST)).cards.len(), 1);
    }

    #[test]
    fn the_prompt_backoff_and_the_failed_retry_outlast_an_idle_gap() {
        let mut backoff = live_native();
        check_at(&mut backoff, 10, SLOW, SystemFocusCheck::Empty);
        check_when_due(&mut backoff, SLOW, SystemFocusCheck::Empty);
        let backoff_until = next_check(&backoff);
        handle(&mut backoff, "a", backoff_until - 1_000);
        tick(&mut backoff, backoff_until - 900);
        assert_eq!(next_check(&backoff), backoff_until);
        attention(&mut backoff, backoff_until - 800, "b");
        assert!(!tick(&mut backoff, backoff_until - 700).contains(&Effect::CheckSystemFocus));

        let mut failed = live_native();
        check_at(&mut failed, 10, FAST, SystemFocusCheck::Failed(DisplayText::new("no shortcut")));
        let retry_at = next_check(&failed);
        handle(&mut failed, "a", 1_000);
        tick(&mut failed, 1_100);
        assert_eq!(next_check(&failed), retry_at);
        attention(&mut failed, 1_200, "b");
        assert!(!tick(&mut failed, 1_300).contains(&Effect::CheckSystemFocus));
    }

    #[test]
    fn an_idle_gap_makes_the_next_native_card_check_at_once() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, SystemFocusCheck::Empty);
        handle(&mut state, "a", 400);
        tick(&mut state, 500);
        attention(&mut state, 600, "b");
        assert!(tick(&mut state, 700).contains(&Effect::CheckSystemFocus));
    }

    #[test]
    fn the_panel_never_sets_missed() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        check_at(&mut state, 10, FAST, named("Work"));
        tick(&mut state, 400);
        assert!(!state.system_focus.missed);
        let start = next_check(&state);
        assert!(tick(&mut state, start).contains(&Effect::CheckSystemFocus));
        assert!(!state.system_focus.missed);
        update(&mut state, DaemonInput::NotificationAccess(NotificationAccess::Allowed { style: crate::native::AlertStyle::Banner }), EpochMs(start + 1));
        let off = checked(&mut state, SystemFocusCheck::Empty, start + FAST);
        assert_eq!(count(&off, &Effect::RepostNotifications), 0, "the new Native surface posts the cards itself");
    }

    #[test]
    fn a_result_with_no_check_in_flight_changes_nothing() {
        let mut state = live_native();
        let before = state.system_focus.clone();
        assert!(checked(&mut state, SystemFocusCheck::Empty, 5).is_empty());
        assert!(checked(&mut state, named("Work"), 6).is_empty());
        assert_eq!(state.system_focus, before);
    }

    #[test]
    fn an_unsupported_result_leaves_the_next_check_time() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, named("Work"));
        let before = next_check(&state);
        check_when_due(&mut state, FAST, SystemFocusCheck::Unsupported);
        assert_eq!(next_check(&state), before);
    }

    #[test]
    fn denied_cards_hide_during_focus_and_ring_once_when_it_ends() {
        let mut state = with_access(NotificationAccess::Denied);
        let offered = attention(&mut state, 1, "a");
        assert!(!offered.contains(&Effect::PlaySound));
        assert!(view(&state, EpochMs(1)).cards.is_empty());
        check_at(&mut state, 10, FAST, named("Work"));
        assert!(view(&state, EpochMs(400)).cards.is_empty());
        let start = next_check(&state);
        let off = check_at(&mut state, start, FAST, SystemFocusCheck::Empty);
        assert_eq!(view(&state, EpochMs(start + FAST)).cards.len(), 1);
        assert_eq!(count(&off, &Effect::PlaySound), 1);
        let still_off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&still_off, &Effect::PlaySound), 0);
    }

    #[test]
    fn denied_cards_with_focus_off_show_after_the_first_fast_check() {
        let mut state = with_access(NotificationAccess::Denied);
        assert!(!attention(&mut state, 1, "a").contains(&Effect::PlaySound));
        assert!(view(&state, EpochMs(5)).cards.is_empty());
        let off = check_at(&mut state, 10, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::PlaySound), 1);
        assert_eq!(view(&state, EpochMs(10 + FAST)).cards.len(), 1);
        let later = 10 + FAST + SOUND_GAP_MS;
        assert!(attention(&mut state, later, "b").contains(&Effect::PlaySound), "a fresh Off does not hold");
        assert_eq!(view(&state, EpochMs(later)).cards.len(), 2);
    }

    #[test]
    fn the_hold_never_empties_the_finished_row() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        if let Some(record) = state.sessions.get_mut(&crate::test_support::session("a")) && let Some(shown) = &mut record.card {
            shown.phase = crate::state::CardPhase::Folded;
        }
        assert!(held_by_focus(&state));
        assert_eq!(view(&state, EpochMs(2)).finished_row.len(), 1);
    }

    #[test]
    fn a_denied_card_that_folds_with_focus_off_stays_in_the_finished_row() {
        let mut state = DaemonState { info_lifetime: InfoLifetime::FoldAfter { show_ms: 1_000 }, ..with_access(NotificationAccess::Denied) };
        send(&mut state, 1, "a", None, AgentEvent::Explicit { kind: Kind::Info, body: DisplayText::new("done") });
        check_at(&mut state, 10, FAST, SystemFocusCheck::Empty);
        assert_eq!(view(&state, EpochMs(10 + FAST)).cards.len(), 1);
        let folded = 1 + 1_000 + HOVER_GRACE_MS;
        tick(&mut state, folded);
        tick(&mut state, folded + 1);
        let model = view(&state, EpochMs(folded + 1));
        assert!(model.cards.is_empty());
        assert_eq!(model.finished_row.len(), 1);
    }

    #[test]
    fn a_failed_check_lifts_the_hold_and_rings_at_once() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        let failed = check_at(&mut state, 10, FAST, SystemFocusCheck::Failed(DisplayText::new("no shortcut")));
        assert_eq!(view(&state, EpochMs(10 + FAST)).cards.len(), 1);
        assert_eq!(count(&failed, &Effect::PlaySound), 1);
        assert!(!state.system_focus.ring_pending);
    }

    #[test]
    fn an_unclear_check_keeps_the_hold_and_the_ring() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        let unclear = check_at(&mut state, 10, SLOW, SystemFocusCheck::Empty);
        assert!(view(&state, EpochMs(10 + SLOW)).cards.is_empty());
        assert!(!unclear.contains(&Effect::PlaySound));
        assert!(state.system_focus.ring_pending);
    }

    #[test]
    fn a_pending_ring_stays_silent_once_access_returns() {
        let mut state = with_access(NotificationAccess::Denied);
        attention(&mut state, 1, "a");
        assert!(state.system_focus.ring_pending);
        update(&mut state, DaemonInput::NotificationAccess(NotificationAccess::NotAsked), EpochMs(2));
        let off = check_at(&mut state, 10, FAST, SystemFocusCheck::Empty);
        assert!(!off.contains(&Effect::PlaySound));
        assert!(!state.system_focus.ring_pending);
    }

    #[test]
    fn linux_cards_never_check_or_hold() {
        let mut state = DaemonState::default();
        assert!(attention(&mut state, 1, "a").contains(&Effect::PlaySound));
        assert_eq!(view(&state, EpochMs(2)).cards.len(), 1);
        for now in [10, FOCUS_POLL_MS * 2, PROMPT_BACKOFF_MS * 2] {
            assert!(!tick(&mut state, now).contains(&Effect::CheckSystemFocus), "{now}");
        }
        assert!(!held_by_focus(&state));
    }

    #[test]
    fn a_slow_named_result_resets_the_slow_count() {
        let mut state = live_native();
        let mut start = 10;
        for check in [SystemFocusCheck::Empty, named("Work"), SystemFocusCheck::Empty] {
            check_at(&mut state, start, SLOW, check);
            assert_eq!(next_check(&state), start + SLOW + FOCUS_POLL_MS);
            start = next_check(&state);
        }
        assert_eq!(state.system_focus.slow_in_a_row, 1);
    }

    #[test]
    fn a_check_awaiting_permission_counts_as_held() {
        let mut state = live_native();
        assert!(tick(&mut state, 10).contains(&Effect::CheckSystemFocus));
        tick(&mut state, 10 + TRUSTED_CHECK_MS);
        assert!(!state.system_focus.missed);
        tick(&mut state, 10 + SLOW);
        assert!(state.system_focus.missed);
        checked(&mut state, named("Do Not Disturb"), 20_000);
        let off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::RepostNotifications), 1);
    }

    #[test]
    fn no_live_card_clears_missed_and_never_reposts() {
        let mut state = live_native();
        check_at(&mut state, 10, FAST, named("Work"));
        tick(&mut state, 400);
        assert!(state.system_focus.missed);
        let start = next_check(&state);
        assert!(tick(&mut state, start).contains(&Effect::CheckSystemFocus));
        handle(&mut state, "a", start + 1);
        let off = checked(&mut state, SystemFocusCheck::Empty, start + FAST);
        assert_eq!(count(&off, &Effect::RepostNotifications), 0, "no card is live when the result arrives");
        let idle = next_check(&state);
        tick(&mut state, idle + 1);
        assert!(!state.system_focus.missed);
        attention(&mut state, idle + 2, "b");
        let later = check_at(&mut state, idle + 3, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&later, &Effect::RepostNotifications), 0);
    }

    #[test]
    fn a_card_arriving_mid_check_takes_the_check_result() {
        let mut state = live_native();
        assert!(tick(&mut state, 10).contains(&Effect::CheckSystemFocus));
        attention(&mut state, 11, "b");
        checked(&mut state, named("Work"), 10 + FAST);
        tick(&mut state, 10 + FAST + 1);
        let off = check_when_due(&mut state, FAST, SystemFocusCheck::Empty);
        assert_eq!(count(&off, &Effect::RepostNotifications), 1);
    }

    #[test]
    fn awaiting_permission_starts_after_the_trusted_limit() {
        let running = SystemFocusState { checking_since: Some(EpochMs(10)), ..SystemFocusState::default() };
        assert!(!awaiting_permission(&running, EpochMs(3_010)));
        assert!(awaiting_permission(&running, EpochMs(3_011)));
        assert!(!awaiting_permission(&SystemFocusState::default(), EpochMs(1_000_000)));
    }

    #[test]
    fn the_reading_serializes_with_a_type_tag() {
        let on = serde_json::to_value(FocusReading::On { mode: DisplayText::new("Work") }).expect("serializes");
        assert_eq!(on, serde_json::json!({ "type": "on", "mode": "Work" }));
        let failed = FocusReading::Unavailable { reason: FocusUnavailable::Failed(DisplayText::new("no shortcut")) };
        let round_trip: FocusReading = serde_json::from_value(serde_json::to_value(&failed).expect("serializes")).expect("parses");
        assert_eq!(round_trip, failed);
    }
}
