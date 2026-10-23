//! How macOS answered the notification permission, and the surface that follows.

use std::collections::{BTreeMap, VecDeque};

use serde::{Deserialize, Serialize};

use crate::CardId;
use crate::view::{CardView, PanelViewModel};
use crate::wire::Kind;

/// The alert style the user chose for thumper in System Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AlertStyle {
    /// Notifications do not appear on screen.
    None,
    /// A banner that leaves on its own.
    Banner,
    /// An alert that stays until dismissed.
    Alert,
}

/// How macOS answered the notification permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NotificationAccess {
    /// This platform has no native notifications.
    #[default]
    Unsupported,
    /// The app has not read the answer yet.
    Unknown,
    /// The user has not been asked.
    NotAsked,
    /// The user allowed notifications.
    Allowed {
        /// The chosen alert style.
        style: AlertStyle,
    },
    /// The user refused notifications.
    Denied,
}

/// Where cards show.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Surface {
    /// macOS notifications.
    Native,
    /// The card panel.
    #[default]
    Cards,
}

/// Chooses the surface for `access`. Only a known refusal or a missing
/// platform feature falls back to the panel.
#[must_use]
pub fn surface_for(access: NotificationAccess) -> Surface {
    match access {
        NotificationAccess::Unsupported | NotificationAccess::Denied => Surface::Cards,
        NotificationAccess::Unknown | NotificationAccess::NotAsked | NotificationAccess::Allowed { .. } => Surface::Native,
    }
}

/// How many ids that already rang the ledger remembers.
pub const RUNG_LIMIT: usize = 512;

/// The content of one macOS notification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeNotification {
    /// The notification identifier: the card id.
    pub id: CardId,
    /// Info or attention.
    pub kind: Kind,
    /// The thread identifier: the location line.
    pub thread: String,
    /// The location line.
    pub title: String,
    /// The session title.
    pub subtitle: Option<String>,
    /// The note, else the card body, else empty.
    pub body: String,
}

/// One notification to post.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativePost {
    /// What to post.
    pub notification: NativeNotification,
    /// True when the notification carries the default sound.
    pub sound: bool,
}

/// What the notifier must post and remove, in order.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NativePlan {
    /// Notifications to post, in model order.
    pub post: Vec<NativePost>,
    /// Ids to remove from Notification Center.
    pub remove: Vec<CardId>,
}

/// What the notifier posted, and which ids already rang.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct NativeLedger {
    /// The notification now posted for each card id.
    pub posted: BTreeMap<CardId, NativeNotification>,
    rung: VecDeque<CardId>,
}

impl NativeLedger {
    /// Records that the notifier applied `plan`.
    pub fn record(&mut self, plan: &NativePlan) {
        for post in &plan.post {
            self.posted.insert(post.notification.id.clone(), post.notification.clone());
        }
        for id in &plan.remove {
            self.posted.remove(id);
        }
        self.mark_rung(plan.post.iter().filter(|post| post.sound).map(|post| post.notification.id.clone()));
    }

    /// Records that `ids` already rang, so a later first post of each is
    /// silent. The ledger keeps at most [`RUNG_LIMIT`] ids, oldest dropped first.
    pub fn mark_rung(&mut self, ids: impl IntoIterator<Item = CardId>) {
        for id in ids {
            if !self.rung.contains(&id) {
                self.rung.push_back(id);
            }
        }
        while self.rung.len() > RUNG_LIMIT {
            self.rung.pop_front();
        }
    }

    fn has_rung(&self, id: &CardId) -> bool {
        self.rung.contains(id)
    }
}

/// The notification for `card`.
#[must_use]
pub fn notification_for(card: &CardView) -> NativeNotification {
    let body = card.note.clone().or_else(|| card.body.clone()).unwrap_or_default();
    NativeNotification {
        id: card.card_id.clone(),
        kind: card.kind,
        thread: card.location.clone(),
        title: card.location.clone(),
        subtitle: card.title.clone(),
        body,
    }
}

/// The difference between what the notifier posted and `model`. The plan does
/// not change the ledger: the caller calls [`NativeLedger::record`] after it
/// applies the plan.
#[must_use]
pub fn native_plan(ledger: &NativeLedger, model: &PanelViewModel) -> NativePlan {
    let post = model
        .cards
        .iter()
        .filter_map(|card| {
            let notification = notification_for(card);
            match ledger.posted.get(&card.card_id) {
                Some(posted) if *posted == notification => None,
                Some(_) => Some(NativePost { notification, sound: false }),
                None => {
                    let sound = card.kind == Kind::Attention && !ledger.has_rung(&card.card_id);
                    Some(NativePost { notification, sound })
                }
            }
        })
        .collect();
    let remove = ledger.posted.keys().filter(|id| !model.cards.iter().any(|card| card.card_id == **id)).cloned().collect();
    NativePlan { post, remove }
}

/// Posts every card in `model` again, with no sound.
#[must_use]
pub fn repost_plan(model: &PanelViewModel) -> NativePlan {
    let post = model.cards.iter().map(|card| NativePost { notification: notification_for(card), sound: false }).collect();
    NativePlan { post, remove: Vec::new() }
}

/// How the notification permission shows in `status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NotificationStatus {
    /// Where cards show.
    pub surface: Surface,
    /// How macOS answered the permission.
    pub access: NotificationAccess,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EpochMs, EventId};

    fn card_id(number: i64) -> CardId {
        CardId::for_event(&EventId::from_parts(EpochMs(number), [0; 10]))
    }

    fn card_view(number: i64, kind: Kind) -> CardView {
        CardView {
            card_id: card_id(number),
            kind,
            location: format!("{number} · code/repo"),
            title: Some("Fix the build".to_string()),
            body: Some("Allow Bash?".to_string()),
            created_ms: EpochMs(number),
            note: None,
        }
    }

    fn model(cards: Vec<CardView>) -> PanelViewModel {
        PanelViewModel { revision: 1, cards, finished_row: Vec::new(), dnd: false, surface: Surface::Native }
    }

    fn applied(ledger: &mut NativeLedger, model: &PanelViewModel) -> NativePlan {
        let plan = native_plan(ledger, model);
        ledger.record(&plan);
        plan
    }

    fn sounds(plan: &NativePlan) -> Vec<(CardId, bool)> {
        plan.post.iter().map(|post| (post.notification.id.clone(), post.sound)).collect()
    }

    #[test]
    fn a_new_attention_card_posts_with_sound_and_a_new_info_card_without() {
        let ledger = NativeLedger::default();
        let plan = native_plan(&ledger, &model(vec![card_view(2, Kind::Info), card_view(1, Kind::Attention)]));
        assert_eq!(sounds(&plan), vec![(card_id(2), false), (card_id(1), true)]);
        assert!(plan.remove.is_empty());
    }

    #[test]
    fn a_changed_card_posts_again_without_sound() {
        let mut ledger = NativeLedger::default();
        applied(&mut ledger, &model(vec![card_view(1, Kind::Attention)]));
        let mut changed = card_view(1, Kind::Attention);
        changed.note = Some("Switch failed: no pane".to_string());
        let plan = native_plan(&ledger, &model(vec![changed]));
        assert_eq!(sounds(&plan), vec![(card_id(1), false)]);
    }

    #[test]
    fn a_card_back_from_a_snooze_posts_without_sound() {
        let mut ledger = NativeLedger::default();
        applied(&mut ledger, &model(vec![card_view(1, Kind::Attention)]));
        let gone = applied(&mut ledger, &model(Vec::new()));
        assert_eq!(gone.remove, vec![card_id(1)]);
        let back = native_plan(&ledger, &model(vec![card_view(1, Kind::Attention)]));
        assert_eq!(sounds(&back), vec![(card_id(1), false)]);
    }

    #[test]
    fn the_ledger_forgets_the_oldest_rung_id_past_the_limit() {
        let mut ledger = NativeLedger::default();
        let count = i64::try_from(RUNG_LIMIT).expect("small") + 1;
        for number in 1..=count {
            applied(&mut ledger, &model(vec![card_view(number, Kind::Attention)]));
        }
        applied(&mut ledger, &model(Vec::new()));
        let first = native_plan(&ledger, &model(vec![card_view(1, Kind::Attention)]));
        assert_eq!(sounds(&first), vec![(card_id(1), true)]);
        let last = native_plan(&ledger, &model(vec![card_view(count, Kind::Attention)]));
        assert_eq!(sounds(&last), vec![(card_id(count), false)]);
    }

    #[test]
    fn a_card_marked_as_rung_posts_without_sound() {
        let mut ledger = NativeLedger::default();
        ledger.mark_rung([card_id(1)]);
        let plan = native_plan(&ledger, &model(vec![card_view(1, Kind::Attention), card_view(2, Kind::Attention)]));
        assert_eq!(sounds(&plan), vec![(card_id(1), false), (card_id(2), true)]);
    }

    #[test]
    fn marking_an_id_twice_keeps_one_entry_within_the_limit() {
        let mut ledger = NativeLedger::default();
        ledger.mark_rung([card_id(1), card_id(1)]);
        let last = i64::try_from(RUNG_LIMIT).expect("small");
        ledger.mark_rung((2..=last).map(card_id));
        let first = native_plan(&ledger, &model(vec![card_view(1, Kind::Attention)]));
        assert_eq!(sounds(&first), vec![(card_id(1), false)]);
        ledger.mark_rung([card_id(last + 1)]);
        let dropped = native_plan(&ledger, &model(vec![card_view(1, Kind::Attention)]));
        assert_eq!(sounds(&dropped), vec![(card_id(1), true)]);
    }

    #[test]
    fn an_unchanged_card_posts_nothing() {
        let mut ledger = NativeLedger::default();
        let cards = model(vec![card_view(1, Kind::Attention), card_view(2, Kind::Info)]);
        applied(&mut ledger, &cards);
        assert_eq!(native_plan(&ledger, &cards), NativePlan::default());
    }

    #[test]
    fn a_card_gone_from_the_model_is_removed() {
        let mut ledger = NativeLedger::default();
        applied(&mut ledger, &model(vec![card_view(1, Kind::Info), card_view(2, Kind::Info)]));
        let plan = native_plan(&ledger, &model(vec![card_view(2, Kind::Info)]));
        assert_eq!(plan.remove, vec![card_id(1)]);
        assert!(plan.post.is_empty());
    }

    #[test]
    fn the_repost_plan_posts_every_card_without_sound_and_removes_nothing() {
        let plan = repost_plan(&model(vec![card_view(2, Kind::Attention), card_view(1, Kind::Info)]));
        assert_eq!(sounds(&plan), vec![(card_id(2), false), (card_id(1), false)]);
        assert!(plan.remove.is_empty());
    }

    #[test]
    fn a_shared_screen_posts_an_empty_body() {
        let mut card = card_view(1, Kind::Attention);
        card.body = None;
        assert_eq!(notification_for(&card).body, "");
    }

    #[test]
    fn a_note_replaces_the_body() {
        let mut card = card_view(1, Kind::Info);
        card.note = Some("Session ended".to_string());
        let notification = notification_for(&card);
        assert_eq!(notification.body, "Session ended");
        assert_eq!(notification.title, "1 · code/repo");
        assert_eq!(notification.thread, "1 · code/repo");
        assert_eq!(notification.subtitle.as_deref(), Some("Fix the build"));
    }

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
}
