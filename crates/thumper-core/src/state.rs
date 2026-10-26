//! Daemon state. Owned by one actor in the daemon and changed only by
//! [`update`](crate::update::update).

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use crate::native::NotificationAccess;
use crate::system_focus::SystemFocusState;
use crate::wire::{InputReason, Kind, Origin, QuietUntil, RepoInfo, WindowLabel};
use crate::{CardId, DesktopSessionId, DisplayText, EpochMs, EventId, PaneKey, PromptId, SessionId};

/// All decision state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DaemonState {
    /// One record per Claude session.
    pub sessions: BTreeMap<SessionId, SessionRecord>,
    /// Cards from `send` with no session.
    pub oneoff_cards: Vec<OneoffCard>,
    /// Do-not-disturb.
    pub dnd: Dnd,
    /// The focused tmux pane, from the pane focus hooks.
    pub focus: Option<FocusedPane>,
    /// True while the pointer is over the stack.
    pub stack_hovered: bool,
    /// The cards on screen when the pointer entered the stack. Cards that
    /// arrive later wait until it leaves, so nothing moves under the pointer.
    /// Closes, focus and DND still take effect at once.
    pub frozen_cards: Option<BTreeSet<CardId>>,
    /// True while the screen is shared. Hides card bodies.
    pub screen_shared: bool,
    /// The last time a sound played.
    pub last_sound_at: Option<EpochMs>,
    /// Increases with every update.
    pub revision: u64,
    /// When info cards leave the screen on their own.
    pub info_lifetime: InfoLifetime,
    /// How macOS answered the notification permission. Chooses the surface.
    pub notification_access: NotificationAccess,
    /// System Focus checks and what they found.
    pub system_focus: SystemFocusState,
}

impl DaemonState {
    /// True while do-not-disturb is on at `now`.
    #[must_use]
    pub fn dnd_active(&self, now: EpochMs) -> bool {
        match self.dnd {
            Dnd::Off => false,
            Dnd::On { until: None } => true,
            Dnd::On { until: Some(until) } => now < until,
        }
    }
}

/// What the daemon knows about one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionRecord {
    /// The latest known pane.
    pub pane: Option<PaneKey>,
    /// The latest known window.
    pub window: Option<WindowLabel>,
    /// The Claude desktop app session, when the agent runs in the app.
    pub desktop_session: Option<DesktopSessionId>,
    /// The repository, outside tmux.
    pub repo: Option<RepoInfo>,
    /// The working directory.
    pub cwd: PathBuf,
    /// The latest session title.
    pub title: Option<DisplayText>,
    /// The current turn.
    pub turn: Turn,
    /// The `sent_at_ms` of the request that started the current turn. An
    /// unseen prompt sent at or before it is stale. `None` until a turn starts.
    pub turn_started_at: Option<EpochMs>,
    /// True once the agent called `send` in the current turn, in any turn
    /// state. A new prompt's turn resets it.
    pub explicit_sent: bool,
    /// Whether the `Stop` backup is silenced.
    pub quiet: QuietMode,
    /// At most one card per session.
    pub card: Option<Card>,
}

impl SessionRecord {
    /// A record for a session first seen in `origin`.
    #[must_use]
    pub fn new(origin: &Origin) -> Self {
        SessionRecord {
            pane: origin.pane.clone(),
            window: origin.window.clone(),
            desktop_session: origin.desktop_session.clone(),
            repo: origin.repo.clone(),
            cwd: origin.cwd.clone(),
            title: origin.session_title.clone(),
            turn: Turn::Idle,
            turn_started_at: None,
            explicit_sent: false,
            quiet: QuietMode::Armed,
            card: None,
        }
    }

    /// Takes the newer location and title facts from `origin`. Absent facts
    /// keep the old value, so a Bash `send` without a title keeps the title.
    pub fn absorb(&mut self, origin: &Origin) {
        if origin.pane.is_some() {
            self.pane.clone_from(&origin.pane);
        }
        if origin.window.is_some() {
            self.window.clone_from(&origin.window);
        }
        if origin.desktop_session.is_some() {
            self.desktop_session.clone_from(&origin.desktop_session);
        }
        if origin.repo.is_some() {
            self.repo.clone_from(&origin.repo);
        }
        if origin.session_title.is_some() {
            self.title.clone_from(&origin.session_title);
        }
        self.cwd.clone_from(&origin.cwd);
    }
}

/// A card from `send` with no session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OneoffCard {
    /// Line 1, fixed when the card was made.
    pub location: String,
    /// The pane, when known.
    pub pane: Option<PaneKey>,
    /// The Claude desktop app session, when known.
    pub desktop_session: Option<DesktopSessionId>,
    /// The card.
    pub card: Card,
}

/// One card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    /// Fresh for every card.
    pub id: CardId,
    /// Info or attention.
    pub kind: Kind,
    /// The event that made it.
    pub cause: CardCause,
    /// Line 3.
    pub body: DisplayText,
    /// The request that made it.
    pub event_id: EventId,
    /// When it was made.
    pub created: EpochMs,
    /// Where it is in its life.
    pub phase: CardPhase,
    /// A status line after a click.
    pub note: Option<CardNote>,
}

/// The event that made a card.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardCause {
    /// `thumper send`.
    Explicit,
    /// The `Stop` backup.
    TurnEnded,
    /// `StopFailure`.
    TurnFailed,
    /// A permission prompt or a question.
    NeedsInput(InputReason),
}

/// Where a card is in its life.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardPhase {
    /// On screen. Info cards fold at `fade_at`.
    Showing {
        /// When an info card folds. `None` when it never folds.
        fade_at: Option<EpochMs>,
    },
    /// In the finished row.
    Folded,
    /// Hidden by the close button until `until`. It shows again only while
    /// the session still waits on the user or still failed in `prompt`.
    Snoozed {
        /// When it shows again.
        until: EpochMs,
        /// The session's prompt when the card was snoozed.
        prompt: Option<PromptId>,
    },
    /// Showing a note, removed at `remove_at`.
    Expiring {
        /// When it goes.
        remove_at: EpochMs,
    },
}

/// A status line shown on a card after a click.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CardNote {
    /// No pane carries the session tag any more.
    SessionEnded,
    /// tmux switched, the window did not come forward.
    NotRaised,
    /// tmux refused the switch.
    SwitchFailed(DisplayText),
    /// The Claude desktop app did not open the session link.
    AppNotOpened,
}

/// The current turn of a session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Turn {
    /// No turn seen yet.
    Idle,
    /// The agent is working.
    Working {
        /// The turn.
        prompt: Option<PromptId>,
    },
    /// The turn ended.
    Finished {
        /// The turn.
        prompt: Option<PromptId>,
    },
    /// The agent waits for the user.
    NeedsYou {
        /// The turn.
        prompt: Option<PromptId>,
        /// Why it waits.
        reason: InputReason,
    },
    /// The turn stopped on an error.
    Failed {
        /// The turn.
        prompt: Option<PromptId>,
    },
}

impl Turn {
    /// The turn's prompt id, when known.
    #[must_use]
    pub fn prompt(&self) -> Option<&PromptId> {
        match self {
            Turn::Idle => None,
            Turn::Working { prompt }
            | Turn::Finished { prompt }
            | Turn::NeedsYou { prompt, .. }
            | Turn::Failed { prompt } => prompt.as_ref(),
        }
    }
}

/// Whether the `Stop` backup is silenced.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuietMode {
    /// `TurnEnded` may show a card.
    Armed,
    /// `TurnEnded` shows no card until `until` happens or `deadline` passes.
    Until {
        /// The event that ends quiet.
        until: QuietUntil,
        /// The latest end.
        deadline: EpochMs,
    },
}

impl QuietMode {
    /// True when `event` ends this quiet mode.
    #[must_use]
    pub fn ends_on(self, event: QuietUntil) -> bool {
        matches!(self, QuietMode::Until { until, .. } if until == event)
    }
}

/// When an info card leaves the screen without a click.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum InfoLifetime {
    /// It stays until a click, the close button, pane focus, or a newer
    /// card from its session.
    #[default]
    UntilHandled,
    /// It folds into the finished row after `show_ms`. Hover pauses the timer.
    FoldAfter {
        /// How long it shows.
        show_ms: i64,
    },
}

impl InfoLifetime {
    /// When an info card offered at `now` folds, or `None` if it never does.
    #[must_use]
    pub fn fade_at(self, now: EpochMs) -> Option<EpochMs> {
        match self {
            Self::UntilHandled => None,
            Self::FoldAfter { show_ms } => Some(now.plus_ms(show_ms)),
        }
    }
}

/// Do-not-disturb.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Dnd {
    /// Cards and sounds as usual.
    #[default]
    Off,
    /// No cards on screen, no sounds.
    On {
        /// The end, or `None` until `dnd off`.
        until: Option<EpochMs>,
    },
}

/// The tmux pane that has focus, and since when.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FocusedPane {
    /// The pane.
    pub pane: PaneKey,
    /// When it gained focus.
    pub since: EpochMs,
}
