//! macOS notifications through `UNUserNotificationCenter`. The center's
//! methods are thread-safe, so they run on the caller's thread. Completion
//! handlers run on an arbitrary thread and only send to the daemon.

#![allow(unsafe_code)] // define_class! and completion blocks need unsafe; see probe E.

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use block2::RcBlock;
use thumper_core::CardId;
use thumper_core::native::{AlertStyle, NativeLedger, NativePlan, NativePost, NotificationAccess, native_plan, repost_plan};
use thumper_core::update::UiIntent;
use thumper_core::view::PanelViewModel;
use thumper_daemon::actor::DaemonHandle;
use thumper_daemon::services::ToastPresenter;
use objc2::rc::Retained;
use objc2::runtime::{Bool, ProtocolObject};
use objc2::{AnyThread, DefinedClass, define_class, msg_send};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol, NSSet, NSString};
use objc2_user_notifications::{
    UNAlertStyle, UNAuthorizationOptions, UNAuthorizationStatus, UNMutableNotificationContent, UNNotification, UNNotificationCategory,
    UNNotificationCategoryOptions, UNNotificationInterruptionLevel, UNNotificationPresentationOptions, UNNotificationRequest,
    UNNotificationResponse, UNNotificationSettings, UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
};

const CATEGORY: &str = "agent";
const DEFAULT_ACTION: &str = "com.apple.UNNotificationDefaultActionIdentifier";
const DISMISS_ACTION: &str = "com.apple.UNNotificationDismissActionIdentifier";
const SETTINGS_POLL: Duration = Duration::from_secs(30);

/// The intent for a click or a dismiss on the notification `identifier`.
/// `None` when the identifier is not a card id or the action is neither.
#[must_use]
pub fn response_intent(identifier: &str, action: &str) -> Option<UiIntent> {
    let card_id = CardId::parse(identifier).ok()?;
    match action {
        DEFAULT_ACTION => Some(UiIntent::Clicked { card_id }),
        DISMISS_ACTION => Some(UiIntent::Closed { card_id }),
        _ => None,
    }
}

/// The access that macOS notification settings describe. A status or a
/// style that this build does not know reads as `Unknown`.
#[must_use]
pub fn access_from(status: UNAuthorizationStatus, style: UNAlertStyle) -> NotificationAccess {
    match status {
        UNAuthorizationStatus::NotDetermined => NotificationAccess::NotAsked,
        UNAuthorizationStatus::Denied => NotificationAccess::Denied,
        UNAuthorizationStatus::Authorized | UNAuthorizationStatus::Provisional | UNAuthorizationStatus::Ephemeral => {
            alert_style(style).map_or(NotificationAccess::Unknown, |style| NotificationAccess::Allowed { style })
        }
        _ => NotificationAccess::Unknown,
    }
}

fn alert_style(style: UNAlertStyle) -> Option<AlertStyle> {
    match style {
        UNAlertStyle::None => Some(AlertStyle::None),
        UNAlertStyle::Banner => Some(AlertStyle::Banner),
        UNAlertStyle::Alert => Some(AlertStyle::Alert),
        _ => None,
    }
}

/// Posts one notification per live card and remembers what it posted.
#[derive(Debug, Default)]
pub struct NativeNotifier {
    ledger: Mutex<NativeLedger>,
}

impl NativeNotifier {
    /// A notifier that has posted nothing.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Removes every notification this notifier posted.
    pub fn clear(&self) {
        let mut ledger = self.ledger.lock().unwrap_or_else(PoisonError::into_inner);
        let remove: Vec<CardId> = ledger.posted.keys().cloned().collect();
        if remove.is_empty() {
            return;
        }
        let plan = NativePlan { post: Vec::new(), remove };
        apply(&plan);
        ledger.record(&plan);
    }

    /// Records that `ids` rang on the panel, so their first notification is silent.
    pub fn mark_rung(&self, ids: Vec<CardId>) {
        self.ledger.lock().unwrap_or_else(PoisonError::into_inner).mark_rung(ids);
    }

    fn apply_with(&self, plan_for: impl FnOnce(&NativeLedger) -> NativePlan) {
        let mut ledger = self.ledger.lock().unwrap_or_else(PoisonError::into_inner);
        let plan = plan_for(&ledger);
        apply(&plan);
        ledger.record(&plan);
    }
}

impl ToastPresenter for NativeNotifier {
    fn present(&self, view: &PanelViewModel) {
        self.apply_with(|ledger| native_plan(ledger, view));
    }

    fn repost(&self, view: &PanelViewModel) {
        self.apply_with(|_| repost_plan(view));
    }
}

fn center() -> Retained<UNUserNotificationCenter> {
    UNUserNotificationCenter::currentNotificationCenter()
}

fn apply(plan: &NativePlan) {
    let center = center();
    if !plan.remove.is_empty() {
        let identifiers: Vec<Retained<NSString>> = plan.remove.iter().map(|id| NSString::from_str(id.as_str())).collect();
        let identifiers = NSArray::from_retained_slice(&identifiers);
        center.removePendingNotificationRequestsWithIdentifiers(&identifiers);
        center.removeDeliveredNotificationsWithIdentifiers(&identifiers);
    }
    for post in &plan.post {
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(&NSString::from_str(post.notification.id.as_str()), &content(post), None);
        center.addNotificationRequest_withCompletionHandler(&request, Some(&post_reporter(post.notification.id.clone())));
    }
}

fn content(post: &NativePost) -> Retained<UNMutableNotificationContent> {
    let notification = &post.notification;
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(&notification.title));
    if let Some(subtitle) = &notification.subtitle {
        content.setSubtitle(&NSString::from_str(subtitle));
    }
    content.setBody(&NSString::from_str(&notification.body));
    content.setThreadIdentifier(&NSString::from_str(&notification.thread));
    content.setCategoryIdentifier(&NSString::from_str(CATEGORY));
    content.setInterruptionLevel(UNNotificationInterruptionLevel::Active);
    if post.sound {
        content.setSound(Some(&UNNotificationSound::defaultSound()));
    }
    content
}

fn post_reporter(id: CardId) -> RcBlock<dyn Fn(*mut NSError)> {
    RcBlock::new(move |error: *mut NSError| {
        // SAFETY: the center passes null or a valid NSError that lives for this call.
        if let Some(error) = unsafe { error.as_ref() } {
            tracing::warn!(card_id = id.as_str(), error = %error.localizedDescription(), "the notification did not post");
        }
    })
}

/// Removes every delivered notification. The previous daemon's cards did not
/// survive the restart, so their notifications must not either.
pub fn remove_all_delivered() {
    center().removeAllDeliveredNotifications();
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements, the class adds no
    // Drop-sensitive state beyond its ivars, and each method signature
    // matches UNUserNotificationCenterDelegate.
    #[unsafe(super(NSObject))]
    #[name = "ThumperNotificationDelegate"]
    #[ivars = DaemonHandle]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl UNUserNotificationCenterDelegate for Delegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            completion.call((UNNotificationPresentationOptions::Banner
                | UNNotificationPresentationOptions::List
                | UNNotificationPresentationOptions::Sound,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion: &block2::DynBlock<dyn Fn()>,
        ) {
            let identifier = response.notification().request().identifier().to_string();
            let action = response.actionIdentifier().to_string();
            match response_intent(&identifier, &action) {
                Some(intent) => self.ivars().send_ui(intent),
                None => tracing::warn!(?identifier, ?action, "a notification response named no card or no known action; dropped"),
            }
            completion.call(());
        }
    }
);

impl Delegate {
    fn new(daemon: DaemonHandle) -> Retained<Self> {
        let this = Self::alloc().set_ivars(daemon);
        // SAFETY: `this` is a freshly allocated instance with its ivars set, and NSObject's `init` returns it initialized.
        unsafe { msg_send![super(this), init] }
    }
}

/// Sets the delegate that turns clicks and dismisses into intents, and
/// registers the `agent` category so macOS reports dismisses. Call it on
/// the main thread before the app finishes launching.
pub fn install_delegate(daemon: DaemonHandle) {
    let center = center();
    let delegate = Delegate::new(daemon);
    center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center holds its delegate weakly, so the delegate must live for the process.
    std::mem::forget(delegate);
    let category = UNNotificationCategory::categoryWithIdentifier_actions_intentIdentifiers_options(
        &NSString::from_str(CATEGORY),
        &NSArray::new(),
        &NSArray::new(),
        UNNotificationCategoryOptions::CustomDismissAction,
    );
    center.setNotificationCategories(&NSSet::from_retained_slice(&[category]));
}

/// Reads the notification settings now and every 30 s, and sends each answer
/// to the daemon. Asks for permission once, on the first `NotAsked`.
pub fn start_settings_poll(daemon: DaemonHandle) {
    let asked = Arc::new(AtomicBool::new(false));
    let spawned = std::thread::Builder::new().name("notification-settings".to_owned()).spawn(move || {
        loop {
            read_settings(&daemon, &asked);
            std::thread::sleep(SETTINGS_POLL);
        }
    });
    if let Err(error) = spawned {
        tracing::error!(%error, "the notification settings poll did not start; a change in System Settings does not reach the daemon");
    }
}

fn read_settings(daemon: &DaemonHandle, asked: &Arc<AtomicBool>) {
    let daemon = daemon.clone();
    let asked = Arc::clone(asked);
    let handler = RcBlock::new(move |settings: NonNull<UNNotificationSettings>| {
        // SAFETY: the center passes a valid settings object that lives for this call.
        let settings = unsafe { settings.as_ref() };
        let access = access_from(settings.authorizationStatus(), settings.alertStyle());
        daemon.report_notification_access(access);
        if access == NotificationAccess::NotAsked && !asked.swap(true, Ordering::SeqCst) {
            request_authorization(&daemon, &asked);
        }
    });
    center().getNotificationSettingsWithCompletionHandler(&handler);
}

fn request_authorization(daemon: &DaemonHandle, asked: &Arc<AtomicBool>) {
    let daemon = daemon.clone();
    let asked = Arc::clone(asked);
    let handler = RcBlock::new(move |granted: Bool, error: *mut NSError| {
        // SAFETY: the center passes null or a valid NSError that lives for this call.
        let error = unsafe { error.as_ref() }.map(|error| error.localizedDescription().to_string());
        tracing::info!(granted = granted.as_bool(), ?error, "the notification permission answer arrived");
        read_settings(&daemon, &asked);
    });
    center().requestAuthorizationWithOptions_completionHandler(UNAuthorizationOptions::Alert | UNAuthorizationOptions::Sound, &handler);
}

#[cfg(test)]
mod tests {
    use super::*;

    const CARD: &str = "card-1";

    fn card_id() -> CardId {
        CardId::parse(CARD).expect("a valid card id")
    }

    #[test]
    fn a_default_click_jumps_and_a_dismiss_closes() {
        assert_eq!(response_intent(CARD, "com.apple.UNNotificationDefaultActionIdentifier"), Some(UiIntent::Clicked { card_id: card_id() }));
        assert_eq!(response_intent(CARD, "com.apple.UNNotificationDismissActionIdentifier"), Some(UiIntent::Closed { card_id: card_id() }));
    }

    #[test]
    fn an_identifier_that_is_not_a_card_id_is_dropped() {
        for identifier in ["probe|%3", "", "card-", "1"] {
            assert_eq!(response_intent(identifier, "com.apple.UNNotificationDefaultActionIdentifier"), None, "{identifier:?}");
            assert_eq!(response_intent(identifier, "com.apple.UNNotificationDismissActionIdentifier"), None, "{identifier:?}");
        }
    }

    #[test]
    fn other_actions_are_ignored() {
        for action in ["jump", "mark", "", "com.apple.UNNotificationDefaultActionIdentifierX"] {
            assert_eq!(response_intent(CARD, action), None, "{action:?}");
        }
    }

    #[test]
    fn settings_map_to_notification_access() {
        let styles = [(UNAlertStyle::None, AlertStyle::None), (UNAlertStyle::Banner, AlertStyle::Banner), (UNAlertStyle::Alert, AlertStyle::Alert)];
        for (native_style, style) in styles {
            let cases = [
                (UNAuthorizationStatus::NotDetermined, NotificationAccess::NotAsked),
                (UNAuthorizationStatus::Denied, NotificationAccess::Denied),
                (UNAuthorizationStatus::Authorized, NotificationAccess::Allowed { style }),
                (UNAuthorizationStatus::Provisional, NotificationAccess::Allowed { style }),
                (UNAuthorizationStatus::Ephemeral, NotificationAccess::Allowed { style }),
                (UNAuthorizationStatus(99), NotificationAccess::Unknown),
            ];
            for (status, expected) in cases {
                assert_eq!(access_from(status, native_style), expected, "{status:?} {native_style:?}");
            }
        }
    }

    #[test]
    fn an_allowed_status_with_an_unknown_style_is_unknown() {
        assert_eq!(access_from(UNAuthorizationStatus::Authorized, UNAlertStyle(7)), NotificationAccess::Unknown);
        assert_eq!(access_from(UNAuthorizationStatus::Denied, UNAlertStyle(7)), NotificationAccess::Denied);
        assert_eq!(access_from(UNAuthorizationStatus::NotDetermined, UNAlertStyle(7)), NotificationAccess::NotAsked);
    }
}
