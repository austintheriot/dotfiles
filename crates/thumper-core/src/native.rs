//! How macOS answered the notification permission, and the surface that follows.

use serde::{Deserialize, Serialize};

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

#[cfg(test)]
mod tests {
    use super::*;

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
