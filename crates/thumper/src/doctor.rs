//! `thumper doctor`: gathers facts about the installation, then checks
//! them with pure rules.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use thumper_core::paths::{Platform, SocketLocation, log_directory, socket_location, state_directory};
use thumper_core::native::{AlertStyle, NotificationAccess};
use thumper_core::status::StatusReport;
use thumper_core::system_focus::{FocusReading, FocusUnavailable};
use thumper_core::wire::encode_line;
use thumper_core::{DisplayText, EpochMs, PaneId};

use crate::child::wait_bounded;
use crate::client;
use crate::context::{self, EnvSnapshot};
use crate::invocation::{self, QUERY_BUDGET};
use crate::log::LOG_FILE;
use crate::{render, tmux};

/// The plugin's key in `enabledPlugins`.
pub const PLUGIN_KEY: &str = "thumper@dotfiles-tools";
/// The launchd label and bundle id of the daemon. The TypeScript app holds a
/// second copy, and a test ties the two together.
pub const LAUNCHD_LABEL: &str = "dev.dotfiles.thumperd";
const PERMISSION_RULES: [&str; 2] = ["Bash(thumper send:*)", "Bash(thumper quiet:*)"];
const CLI_LOG_WARN_BYTES: u64 = 50 * 1024 * 1024;
const MEBIBYTE: u64 = 1024 * 1024;
const CHILD_LIMIT: Duration = Duration::from_secs(2);
/// When the committed `thumper-focus.shortcut` signature expires. A test ties
/// this to the file.
pub const SIGNED_SHORTCUT_EXPIRES: &str = "2027-11-16T20:04:16Z";
/// [`SIGNED_SHORTCUT_EXPIRES`] in epoch milliseconds.
pub const SIGNED_SHORTCUT_EXPIRES_MS: i64 = 1_826_395_456_000;
const SIGNATURE_WARN_DAYS: i64 = 30;
const DAY_MS: i64 = 86_400_000;

/// Whether launchd runs the daemon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchdState {
    /// Loaded in the user's GUI domain, with a live process.
    Running,
    /// Loaded, but launchd has no live process for it, for example while it
    /// retries a spawn that the kernel kills.
    NotRunning(LaunchdJob),
    /// Not loaded.
    NotLoaded,
    /// Turned off in Login Items.
    Disabled,
    /// `launchctl` or `id` did not answer in time, or did not start.
    Unknown,
}

/// What `launchctl print` says about a loaded job, in launchctl's words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchdJob {
    /// The job's `state`, such as `running` or `spawn scheduled`.
    pub state: String,
    /// The `last exit code`. `None` when the job never exited.
    pub last_exit: Option<String>,
}

/// The answer to `launchctl print <domain>/<label>`.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PrintAnswer {
    /// launchctl did not answer in time, or did not start.
    NoAnswer,
    /// launchctl answered that the job is not loaded.
    NotLoaded,
    /// The job is loaded, and this is the printed text.
    Loaded(String),
}

/// The CLI log file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogFile {
    /// Where the file is.
    pub path: PathBuf,
    /// Its size in bytes.
    pub bytes: u64,
}

/// Everything the checks read.
#[derive(Debug, Clone)]
pub struct DoctorFacts {
    /// This machine's platform.
    pub platform: Platform,
    /// The first `thumper` on PATH.
    pub cli_on_path: Option<PathBuf>,
    /// This binary.
    pub cli_self: Option<PathBuf>,
    /// The socket location.
    pub socket: SocketLocation,
    /// The daemon's status report, or why there is none.
    pub status: Result<StatusReport, String>,
    /// The stamp the last install wrote.
    pub installed_stamp: Option<String>,
    /// The text of `~/.claude/settings.json`.
    pub settings: Option<String>,
    /// `$TMUX_PANE` is set.
    pub in_tmux_pane: bool,
    /// Whether this pane has a session tag. `None` outside tmux or when unreadable.
    pub pane_session_tag: Option<bool>,
    /// tmux's `focus-events`. `None` outside tmux.
    pub focus_events: Option<bool>,
    /// terminal-notifier or notify-send.
    pub fallback_notifier: Option<PathBuf>,
    /// The launchd agent. `None` off macOS.
    pub launchd: Option<LaunchdState>,
    /// The CLI log. `None` when there is no log yet.
    pub cli_log: Option<LogFile>,
    /// The clock, read once.
    pub now: EpochMs,
}

/// A check's result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckStatus {
    /// Fine.
    Pass,
    /// Works, with a gap.
    Warn,
    /// Broken.
    Fail,
}

/// One check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Check {
    /// Short name.
    pub name: &'static str,
    /// Result.
    pub status: CheckStatus,
    /// What was found, and what to do. Safe to print on one line.
    pub detail: String,
}

fn check(name: &'static str, status: CheckStatus, detail: impl Into<String>) -> Check {
    let detail = detail.into();
    Check { name, status, detail: DisplayText::new(&detail).as_str().replace('\n', " ") }
}

/// Runs every rule over `facts`.
pub fn evaluate(facts: &DoctorFacts) -> Vec<Check> {
    let mut checks = vec![cli_check(facts), socket_check(&facts.socket), daemon_check(&facts.status)];
    if let Ok(report) = &facts.status {
        checks.push(current_check(report, facts.installed_stamp.as_deref()));
        checks.push(tools_check(report, facts.platform));
        if facts.platform == Platform::MacOs {
            checks.push(notifications_check(report));
            checks.push(focus_shortcut_check(report));
            checks.push(signature_check(facts.now));
        }
    }
    checks.extend(settings_checks(facts.settings.as_deref()));
    checks.extend(tmux_checks(facts));
    checks.push(match &facts.fallback_notifier {
        Some(path) => check("fallback notifier", CheckStatus::Pass, path.display().to_string()),
        None => check("fallback notifier", CheckStatus::Warn, "terminal-notifier or notify-send not found: no notification when the daemon is down"),
    });
    if let Some(state) = &facts.launchd {
        checks.push(login_item_check(state));
    }
    checks.push(cli_log_check(facts.cli_log.as_ref()));
    checks
}

fn cli_check(facts: &DoctorFacts) -> Check {
    match (&facts.cli_on_path, &facts.cli_self) {
        (None, _) => check("cli on PATH", CheckStatus::Fail, "thumper is not on PATH: hooks call ~/.local/bin/thumper, run `config build`"),
        (Some(found), Some(this)) if found != this => {
            check("cli on PATH", CheckStatus::Warn, format!("PATH resolves {}, but this is {}", found.display(), this.display()))
        }
        (Some(found), _) => check("cli on PATH", CheckStatus::Pass, found.display().to_string()),
    }
}

fn socket_check(socket: &SocketLocation) -> Check {
    match socket {
        SocketLocation::At(path) => check("socket", CheckStatus::Pass, path.display().to_string()),
        SocketLocation::Unavailable(reason) => check("socket", CheckStatus::Fail, format!("no socket path: {reason}")),
    }
}

fn daemon_check(status: &Result<StatusReport, String>) -> Check {
    match status {
        Ok(report) => check(
            "daemon answers",
            CheckStatus::Pass,
            format!("stamp {}, up {}", report.daemon.stamp, render::duration_text(report.now_ms.since(report.daemon.started_ms))),
        ),
        Err(problem) => check("daemon answers", CheckStatus::Fail, format!("{problem}: run `config build --tools`")),
    }
}

fn current_check(report: &StatusReport, installed: Option<&str>) -> Check {
    match installed {
        Some(stamp) if stamp == report.daemon.stamp => check("daemon is current", CheckStatus::Pass, stamp.to_string()),
        Some(stamp) => check(
            "daemon is current",
            CheckStatus::Warn,
            format!("running {}, installed {stamp}: run `config build --tools`", report.daemon.stamp),
        ),
        None => check("daemon is current", CheckStatus::Warn, "no install stamp: run `config build --tools`"),
    }
}

fn tools_check(report: &StatusReport, platform: Platform) -> Check {
    let missing: Vec<&str> = report.daemon.tools.iter().filter(|tool| tool.path.is_none()).map(|tool| tool.name.as_str()).collect();
    if missing.contains(&"tmux") {
        return check("daemon tools", CheckStatus::Fail, "the daemon cannot find tmux: clicks cannot switch panes; set THUMPER_TMUX in the launchd plist");
    }
    match (missing.is_empty(), platform) {
        (true, _) => check("daemon tools", CheckStatus::Pass, "every tool resolves"),
        (false, Platform::MacOs) => {
            check("daemon tools", CheckStatus::Warn, format!("not found: {}; the raise uses app activation only", missing.join(", ")))
        }
        (false, _) => check("daemon tools", CheckStatus::Warn, format!("not found: {}", missing.join(", "))),
    }
}

fn notifications_check(report: &StatusReport) -> Check {
    const PERSISTENT: &str = "set System Settings > Notifications > thumperd > Alert style to Persistent";
    let name = "notifications";
    match report.notifications.access {
        NotificationAccess::Allowed { style: AlertStyle::Alert } => check(name, CheckStatus::Pass, "allowed, alert style Persistent"),
        NotificationAccess::Allowed { style: AlertStyle::Banner } => check(name, CheckStatus::Warn, format!("banners vanish after 5 s: {PERSISTENT}")),
        NotificationAccess::Allowed { style: AlertStyle::None } => {
            check(name, CheckStatus::Warn, format!("notifications go only to Notification Center: {PERSISTENT}"))
        }
        NotificationAccess::Unknown | NotificationAccess::NotAsked => check(name, CheckStatus::Warn, "not answered yet: run doctor again in 30 s"),
        NotificationAccess::Denied => {
            check(name, CheckStatus::Fail, "cards instead of notifications: allow thumperd in System Settings > Notifications")
        }
        NotificationAccess::Unsupported => {
            check(name, CheckStatus::Warn, "the daemon reports no native notifications: run `config build --tools` to update it")
        }
    }
}

fn focus_shortcut_check(report: &StatusReport) -> Check {
    let name = "focus shortcut";
    let focus = &report.system_focus;
    match &focus.reading {
        FocusReading::Unavailable { reason: FocusUnavailable::Failed(_) } => check(
            name,
            CheckStatus::Fail,
            "install the shortcut: `open ~/Applications/thumperd.app/Contents/Resources/thumper-focus.shortcut` and click Add Shortcut",
        ),
        FocusReading::Unavailable { reason: FocusUnavailable::Unsupported } => {
            check(name, CheckStatus::Warn, "this daemon cannot read system Focus")
        }
        _ if focus.awaiting_permission => check(name, CheckStatus::Warn, "click Always Allow in the Shortcuts prompt"),
        FocusReading::Unclear => check(name, CheckStatus::Warn, SLOW_FOCUS_CHECKS),
        _ if focus.slow_in_a_row >= 2 => check(name, CheckStatus::Warn, SLOW_FOCUS_CHECKS),
        FocusReading::Unknown => check(name, CheckStatus::Pass, "not checked yet: no notification has needed a check"),
        FocusReading::Off | FocusReading::On { .. } => check(name, CheckStatus::Pass, "the thumper-focus shortcut answers"),
    }
}

const SLOW_FOCUS_CHECKS: &str = "Focus checks were slow: Shortcuts asked to share Focus and got no Always Allow, or the Mac was busy. During a Focus, run `shortcuts run thumper-focus` and click Always Allow";

fn signed_shortcut_date() -> String {
    SIGNED_SHORTCUT_EXPIRES.split('T').next().unwrap_or(SIGNED_SHORTCUT_EXPIRES).to_string()
}

fn signature_check(now: EpochMs) -> Check {
    let name = "focus shortcut signature";
    let date = signed_shortcut_date();
    let days_left = (SIGNED_SHORTCUT_EXPIRES_MS - now.0).div_euclid(DAY_MS);
    if now.0 > SIGNED_SHORTCUT_EXPIRES_MS {
        check(
            name,
            CheckStatus::Fail,
            format!("the signed shortcut expired on {date}: run `bun scripts/sign-focus-shortcut.ts` and commit the result. Existing installs keep working, but new installs can fail"),
        )
    } else if SIGNED_SHORTCUT_EXPIRES_MS - now.0 <= SIGNATURE_WARN_DAYS * DAY_MS {
        check(
            name,
            CheckStatus::Warn,
            format!("the signed shortcut expires on {date}: run `bun scripts/sign-focus-shortcut.ts` and commit the result"),
        )
    } else {
        check(name, CheckStatus::Pass, format!("valid until {date}, {days_left} days left"))
    }
}

fn settings_checks(settings: Option<&str>) -> Vec<Check> {
    let Some(value) = settings.and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok()) else {
        return vec![check("plugin enabled", CheckStatus::Fail, "~/.claude/settings.json is missing or not JSON")];
    };
    let enabled = value["enabledPlugins"][PLUGIN_KEY] == serde_json::Value::Bool(true);
    let allowed: Vec<&str> = value["permissions"]["allow"].as_array().map(|rules| rules.iter().filter_map(|rule| rule.as_str()).collect()).unwrap_or_default();
    let missing: Vec<&str> = PERMISSION_RULES.iter().copied().filter(|rule| !allowed.contains(rule)).collect();
    vec![
        if enabled {
            check("plugin enabled", CheckStatus::Pass, PLUGIN_KEY)
        } else {
            check("plugin enabled", CheckStatus::Fail, format!("enabledPlugins has no \"{PLUGIN_KEY}\": true"))
        },
        if missing.is_empty() {
            check("permission rules", CheckStatus::Pass, "send and quiet are allowed")
        } else {
            check("permission rules", CheckStatus::Warn, format!("missing from permissions.allow: {}; agents get a prompt", missing.join(", ")))
        },
    ]
}

fn tmux_checks(facts: &DoctorFacts) -> Vec<Check> {
    if !facts.in_tmux_pane {
        return vec![check("tmux pane", CheckStatus::Warn, "$TMUX_PANE is unset: run doctor inside tmux; outside tmux a click only raises the terminal")];
    }
    let mut checks = vec![check("tmux pane", CheckStatus::Pass, "inside tmux")];
    match facts.pane_session_tag {
        Some(true) => checks.push(check("session tag", CheckStatus::Pass, "this pane has @thumper_session")),
        Some(false) => checks.push(check(
            "session tag",
            CheckStatus::Warn,
            "this pane has no @thumper_session: start Claude Code here, or check that the SessionStart hook runs",
        )),
        None => checks.push(check("session tag", CheckStatus::Warn, "could not read this pane's tags from tmux")),
    }
    match facts.focus_events {
        Some(true) => checks.push(check("focus events", CheckStatus::Pass, "focus-events is on")),
        Some(false) => checks.push(check("focus events", CheckStatus::Fail, "focus-events is off: add `set -g focus-events on` to tmux.conf")),
        None => checks.push(check("focus events", CheckStatus::Warn, "could not read focus-events from tmux")),
    }
    checks
}

fn login_item_check(state: &LaunchdState) -> Check {
    match state {
        LaunchdState::Running => check("login item", CheckStatus::Pass, format!("{LAUNCHD_LABEL} is loaded and running")),
        LaunchdState::NotRunning(job) => check(
            "login item",
            CheckStatus::Fail,
            format!(
                "{LAUNCHD_LABEL} is loaded but not running (state {}, last exit {}): run `config build --tools`, and look for a crash report in ~/Library/Logs/DiagnosticReports/thumperd-*.ips",
                job.state,
                job.last_exit.as_deref().unwrap_or("none")
            ),
        ),
        LaunchdState::NotLoaded => check("login item", CheckStatus::Fail, format!("{LAUNCHD_LABEL} is not loaded: run `config build --tools`")),
        LaunchdState::Disabled => check(
            "login item",
            CheckStatus::Fail,
            "turned off: System Settings > General > Login Items & Extensions > Allow in the Background",
        ),
        LaunchdState::Unknown => check("login item", CheckStatus::Warn, "launchctl did not answer in time: run `launchctl print gui/$(id -u)` by hand"),
    }
}

fn cli_log_check(log: Option<&LogFile>) -> Check {
    match log {
        None => check("cli log", CheckStatus::Pass, "no log yet"),
        Some(file) if file.bytes < CLI_LOG_WARN_BYTES => {
            check("cli log", CheckStatus::Pass, format!("{}, {} MiB", file.path.display(), file.bytes / MEBIBYTE))
        }
        Some(file) => check(
            "cli log",
            CheckStatus::Warn,
            format!("{} is {} MiB: the CLI never rotates it, so delete it when you do not need the history", file.path.display(), file.bytes / MEBIBYTE),
        ),
    }
}

/// True when `launchctl print-disabled` lists `label` as disabled. macOS has
/// printed both `=> disabled` and `=> true` for that.
pub fn parse_disabled(output: &str, label: &str) -> bool {
    let quoted = format!("\"{label}\"");
    output.lines().any(|line| {
        let mut parts = line.trim().splitn(2, "=>");
        parts.next().is_some_and(|key| key.trim() == quoted)
            && parts.next().is_some_and(|value| matches!(value.trim(), "disabled" | "true"))
    })
}

/// One line per check.
pub fn render(checks: &[Check]) -> String {
    checks
        .iter()
        .map(|check| {
            let tag = match check.status {
                CheckStatus::Pass => "ok    ",
                CheckStatus::Warn => "warn  ",
                CheckStatus::Fail => "FAIL  ",
            };
            format!("{tag}{}: {}\n", check.name, check.detail)
        })
        .collect()
}

/// True when any check failed.
pub fn any_failed(checks: &[Check]) -> bool {
    checks.iter().any(|check| check.status == CheckStatus::Fail)
}

/// Reads every fact. Each read that fails becomes `None` or an `Err`, never a panic.
pub fn gather(env: &EnvSnapshot) -> DoctorFacts {
    let platform = Platform::current();
    let socket = socket_location(&env.path_inputs());
    let tmux_socket = env.tmux.as_deref().and_then(tmux::socket_from_tmux_env);
    let pane = env.tmux_pane.as_deref().and_then(|pane| PaneId::parse(pane).ok());
    let pane_session_tag = match (&tmux_socket, &pane) {
        (Some(socket), Some(pane)) => tmux::read_pane(socket, pane)
            .ok()
            .and_then(|line| tmux::parse_pane_line(&line, socket.clone(), pane.clone()).ok())
            .map(|facts| facts.session_tag.is_some()),
        _ => None,
    };
    let focus_events = tmux_socket.as_ref().and_then(|socket| tmux::show_global_option(socket, "focus-events").ok()).map(|value| value.trim() == "on");
    let notifier = match platform {
        Platform::MacOs => "terminal-notifier",
        Platform::Linux | Platform::Other => "notify-send",
    };
    DoctorFacts {
        platform,
        cli_on_path: find_on_path("thumper"),
        cli_self: std::env::current_exe().ok(),
        status: query_status(&socket, env),
        socket,
        installed_stamp: state_directory(&env.path_inputs())
            .and_then(|directory| std::fs::read_to_string(directory.join("installed-stamp")).ok())
            .map(|text| text.trim().to_string()),
        settings: env.home.as_ref().and_then(|home| std::fs::read_to_string(home.join(".claude/settings.json")).ok()),
        in_tmux_pane: env.tmux_pane.is_some(),
        pane_session_tag,
        focus_events,
        fallback_notifier: find_on_path(notifier),
        launchd: (platform == Platform::MacOs).then(launchd_state),
        cli_log: cli_log(env),
        now: context::clock(),
    }
}

fn query_status(socket: &SocketLocation, env: &EnvSnapshot) -> Result<StatusReport, String> {
    let path = match socket {
        SocketLocation::At(path) => path,
        SocketLocation::Unavailable(reason) => return Err(render::delivery_problem(&client::Delivery::NoSocket(reason))),
    };
    let inputs = context::gather(&crate::cli::Command::Doctor, env, context::clock(), context::random_bytes());
    let line = encode_line(&invocation::status_request(&inputs)).map_err(|error| format!("the request did not encode: {error}"))?;
    render::report_from(&client::deliver(path, &line, QUERY_BUDGET))
}

fn cli_log(env: &EnvSnapshot) -> Option<LogFile> {
    let path = log_directory(&env.path_inputs())?.join(LOG_FILE);
    std::fs::metadata(&path).ok().map(|metadata| LogFile { path, bytes: metadata.len() })
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|directory| directory.join(name)).find(|candidate| is_executable(candidate))
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

fn launchd_state() -> LaunchdState {
    let Some(uid) = run_text("/usr/bin/id", &["-u"]).map(|text| text.trim().to_string()) else { return LaunchdState::Unknown };
    let domain = format!("gui/{uid}");
    let disabled = run_text("/bin/launchctl", &["print-disabled", &domain]).map(|output| parse_disabled(&output, LAUNCHD_LABEL));
    let printed = print_job("/bin/launchctl", &["print", &format!("{domain}/{LAUNCHD_LABEL}")]);
    launchd_from(disabled, printed)
}

/// `None` means the question got no answer. A loaded agent whose disabled
/// check never ran is `Unknown`, because a Login Items switch can be off.
fn launchd_from(disabled: Option<bool>, printed: PrintAnswer) -> LaunchdState {
    match (disabled, printed) {
        (Some(true), _) => LaunchdState::Disabled,
        (_, PrintAnswer::NotLoaded) => LaunchdState::NotLoaded,
        (Some(false), PrintAnswer::Loaded(text)) => match parse_job(&text) {
            Some(job) if job.state == "running" => LaunchdState::Running,
            Some(job) => LaunchdState::NotRunning(job),
            None => LaunchdState::Unknown,
        },
        (None, PrintAnswer::Loaded(_)) | (_, PrintAnswer::NoAnswer) => LaunchdState::Unknown,
    }
}

/// The top-level `state` and `last exit code` of a `launchctl print` job.
/// Nested blocks, such as endpoints, carry their own `state` lines.
pub fn parse_job(printed: &str) -> Option<LaunchdJob> {
    let top_level = |key: &str| {
        printed
            .lines()
            .filter(|line| line.starts_with('\t') && !line.starts_with("\t\t"))
            .find_map(|line| line.trim().strip_prefix(key)?.trim_start().strip_prefix('=').map(|value| value.trim().to_string()))
    };
    let state = top_level("state")?;
    let last_exit = top_level("last exit code").filter(|code| code != "(never exited)");
    Some(LaunchdJob { state, last_exit })
}

fn print_job(program: &str, arguments: &[&str]) -> PrintAnswer {
    let Ok(mut child) = Command::new(program).args(arguments).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else {
        return PrintAnswer::NoAnswer;
    };
    let Ok(status) = wait_bounded(&mut child, CHILD_LIMIT) else { return PrintAnswer::NoAnswer };
    let Ok(output) = child.wait_with_output() else { return PrintAnswer::NoAnswer };
    if status.success() { PrintAnswer::Loaded(String::from_utf8_lossy(&output.stdout).into_owned()) } else { PrintAnswer::NotLoaded }
}

fn run_text(program: &str, arguments: &[&str]) -> Option<String> {
    let mut child = Command::new(program).args(arguments).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let status = wait_bounded(&mut child, CHILD_LIMIT).ok()?;
    let output = child.wait_with_output().ok()?;
    status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use thumper_core::EpochMs;
    use thumper_core::paths::{Platform, SocketLocation};
    use thumper_core::DisplayText;
    use thumper_core::native::{AlertStyle, NotificationAccess, NotificationStatus, Surface};
    use thumper_core::status::{DaemonFacts, DndStatus, StatusReport, SystemFocusStatus, ToolStatus};
    use thumper_core::system_focus::{FocusReading, FocusUnavailable};

    use super::*;

    const GOOD_SETTINGS: &str = r#"{
        "enabledPlugins": { "thumper@dotfiles-tools": true },
        "permissions": { "allow": ["Bash(thumper send:*)", "Bash(thumper quiet:*)"] }
    }"#;

    fn report(stamp: &str, aerospace: Option<&str>) -> StatusReport {
        StatusReport {
            daemon: DaemonFacts {
                stamp: stamp.to_string(),
                started_ms: EpochMs(0),
                tools: vec![
                    ToolStatus { name: "tmux".to_string(), path: Some("/opt/homebrew/bin/tmux".into()) },
                    ToolStatus { name: "aerospace".to_string(), path: aerospace.map(PathBuf::from) },
                ],
            },
            now_ms: EpochMs(1),
            dnd: DndStatus { on: false, until_ms: None },
            sessions: Vec::new(),
            decisions: Vec::new(),
            notifications: NotificationStatus { surface: Surface::Native, access: NotificationAccess::Allowed { style: AlertStyle::Alert } },
            system_focus: Default::default(),
        }
    }

    fn healthy() -> DoctorFacts {
        DoctorFacts {
            platform: Platform::MacOs,
            cli_on_path: Some(PathBuf::from("/home/dev/.local/bin/thumper")),
            cli_self: Some(PathBuf::from("/home/dev/.local/bin/thumper")),
            socket: SocketLocation::At(PathBuf::from("/home/dev/Library/Application Support/thumper/thumper.sock")),
            status: Ok(report("stamp-1", Some("/opt/homebrew/bin/aerospace"))),
            installed_stamp: Some("stamp-1".to_string()),
            settings: Some(GOOD_SETTINGS.to_string()),
            in_tmux_pane: true,
            pane_session_tag: Some(true),
            focus_events: Some(true),
            fallback_notifier: Some(PathBuf::from("/opt/homebrew/bin/terminal-notifier")),
            launchd: Some(LaunchdState::Running),
            cli_log: Some(LogFile { path: PathBuf::from("/home/dev/Library/Logs/thumper/cli.log"), bytes: 1_024 }),
            now: EpochMs(SIGNED_SHORTCUT_EXPIRES_MS - 365 * DAY_MS),
        }
    }

    fn with_report(change: impl FnOnce(&mut StatusReport)) -> DoctorFacts {
        let mut changed = report("stamp-1", Some("/opt/homebrew/bin/aerospace"));
        change(&mut changed);
        DoctorFacts { status: Ok(changed), ..healthy() }
    }

    fn allowed(style: AlertStyle) -> NotificationAccess {
        NotificationAccess::Allowed { style }
    }

    fn notifications_with(access: NotificationAccess) -> DoctorFacts {
        with_report(|report| report.notifications = NotificationStatus { surface: Surface::Native, access })
    }

    fn focus_with(reading: FocusReading, awaiting_permission: bool, slow_in_a_row: u8) -> DoctorFacts {
        with_report(|report| report.system_focus = SystemFocusStatus { reading, awaiting_permission, slow_in_a_row })
    }

    fn status_of(checks: &[Check], name: &str) -> CheckStatus {
        checks.iter().find(|check| check.name == name).map(|check| check.status).unwrap_or_else(|| panic!("no check {name}"))
    }

    fn detail_of<'a>(checks: &'a [Check], name: &str) -> &'a str {
        checks.iter().find(|check| check.name == name).map(|check| check.detail.as_str()).unwrap_or_else(|| panic!("no check {name}"))
    }

    #[test]
    fn a_healthy_install_passes_everything() {
        let checks = evaluate(&healthy());
        assert!(checks.iter().all(|check| check.status == CheckStatus::Pass), "{checks:?}");
        assert!(!any_failed(&checks));
    }

    #[test]
    fn notifications_check_passes_alerts_warns_banners_none_and_unanswered_and_fails_denied() {
        let checks = evaluate(&notifications_with(allowed(AlertStyle::Alert)));
        assert_eq!(status_of(&checks, "notifications"), CheckStatus::Pass);

        let checks = evaluate(&notifications_with(allowed(AlertStyle::Banner)));
        assert_eq!(status_of(&checks, "notifications"), CheckStatus::Warn);
        assert_eq!(
            detail_of(&checks, "notifications"),
            "banners vanish after 5 s: set System Settings > Notifications > thumperd > Alert style to Persistent"
        );

        let checks = evaluate(&notifications_with(allowed(AlertStyle::None)));
        assert_eq!(status_of(&checks, "notifications"), CheckStatus::Warn);
        assert_eq!(
            detail_of(&checks, "notifications"),
            "notifications go only to Notification Center: set System Settings > Notifications > thumperd > Alert style to Persistent"
        );

        for access in [NotificationAccess::Unknown, NotificationAccess::NotAsked] {
            let checks = evaluate(&notifications_with(access));
            assert_eq!(status_of(&checks, "notifications"), CheckStatus::Warn, "{access:?}");
            assert_eq!(detail_of(&checks, "notifications"), "not answered yet: run doctor again in 30 s");
        }

        let checks = evaluate(&notifications_with(NotificationAccess::Denied));
        assert_eq!(status_of(&checks, "notifications"), CheckStatus::Fail);
        assert_eq!(detail_of(&checks, "notifications"), "cards instead of notifications: allow thumperd in System Settings > Notifications");
    }

    #[test]
    fn the_new_checks_run_on_macos_with_a_report_only() {
        let names = ["notifications", "focus shortcut", "focus shortcut signature"];
        let linux = evaluate(&DoctorFacts { platform: Platform::Linux, ..healthy() });
        let down = evaluate(&DoctorFacts { status: Err("the daemon is not running".to_string()), ..healthy() });
        for name in names {
            assert!(linux.iter().all(|check| check.name != name), "{name} on linux");
            assert!(down.iter().all(|check| check.name != name), "{name} without a report");
            assert!(evaluate(&healthy()).iter().any(|check| check.name == name), "{name} on macOS");
        }
    }

    #[test]
    fn focus_shortcut_check_rows() {
        for reading in [FocusReading::Off, FocusReading::On { mode: DisplayText::new("Work") }] {
            let checks = evaluate(&focus_with(reading.clone(), false, 0));
            assert_eq!(status_of(&checks, "focus shortcut"), CheckStatus::Pass, "{reading:?}");
            assert_eq!(detail_of(&checks, "focus shortcut"), "the thumper-focus shortcut answers", "{reading:?}");
        }
        let unknown = evaluate(&focus_with(FocusReading::Unknown, false, 0));
        assert_eq!(status_of(&unknown, "focus shortcut"), CheckStatus::Pass);
        assert_eq!(detail_of(&unknown, "focus shortcut"), "not checked yet: no notification has needed a check");

        let checks = evaluate(&focus_with(FocusReading::Unknown, true, 0));
        assert_eq!(status_of(&checks, "focus shortcut"), CheckStatus::Warn);
        assert_eq!(detail_of(&checks, "focus shortcut"), "click Always Allow in the Shortcuts prompt");

        let slow = "Focus checks were slow: Shortcuts asked to share Focus and got no Always Allow, or the Mac was busy. During a Focus, run `shortcuts run thumper-focus` and click Always Allow";
        for facts in [focus_with(FocusReading::Unclear, false, 0), focus_with(FocusReading::Off, false, 2), focus_with(FocusReading::Off, false, 3)] {
            let checks = evaluate(&facts);
            assert_eq!(status_of(&checks, "focus shortcut"), CheckStatus::Warn);
            assert_eq!(detail_of(&checks, "focus shortcut"), slow);
        }
        assert_eq!(status_of(&evaluate(&focus_with(FocusReading::Off, false, 1)), "focus shortcut"), CheckStatus::Pass);

        let failed = FocusReading::Unavailable { reason: FocusUnavailable::Failed(DisplayText::new("no such shortcut")) };
        let checks = evaluate(&focus_with(failed, false, 0));
        assert_eq!(status_of(&checks, "focus shortcut"), CheckStatus::Fail);
        assert_eq!(
            detail_of(&checks, "focus shortcut"),
            "install the shortcut: `open ~/Applications/thumperd.app/Contents/Resources/thumper-focus.shortcut` and click Add Shortcut"
        );
    }

    #[test]
    fn the_signature_check_warns_thirty_days_before_expiry_and_fails_after() {
        let at = |now_ms: i64| evaluate(&DoctorFacts { now: EpochMs(now_ms), ..healthy() });
        let name = "focus shortcut signature";

        assert_eq!(status_of(&at(SIGNED_SHORTCUT_EXPIRES_MS - 31 * DAY_MS), name), CheckStatus::Pass);

        let checks = at(SIGNED_SHORTCUT_EXPIRES_MS - 30 * DAY_MS);
        assert_eq!(status_of(&checks, name), CheckStatus::Warn);
        let detail = detail_of(&checks, name);
        assert!(detail.contains("2027-11-16") && detail.contains("bun scripts/sign-focus-shortcut.ts"), "{detail}");

        let checks = at(SIGNED_SHORTCUT_EXPIRES_MS + 1);
        assert_eq!(status_of(&checks, name), CheckStatus::Fail);
        let detail = detail_of(&checks, name);
        assert!(detail.contains("2027-11-16") && detail.contains("new installs can fail"), "{detail}");
    }

    #[test]
    fn the_signature_date_is_the_date_part_of_the_expiry_constant() {
        assert_eq!(signed_shortcut_date(), "2027-11-16");
    }

    #[test]
    fn a_dead_daemon_fails() {
        let facts = DoctorFacts { status: Err("the daemon is not running".to_string()), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "daemon answers"), CheckStatus::Fail);
        assert!(any_failed(&checks));
    }

    #[test]
    fn a_stale_daemon_warns_with_the_reinstall_command_not_a_kickstart() {
        let facts = DoctorFacts { installed_stamp: Some("stamp-2".to_string()), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "daemon is current"), CheckStatus::Warn);
        let detail = detail_of(&checks, "daemon is current");
        assert!(detail.contains("config build --tools"), "{detail}");
        assert!(!detail.contains("kickstart"), "a kickstart runs the new binary under the old signature: {detail}");
    }

    #[test]
    fn missing_settings_entries_are_named() {
        let facts = DoctorFacts { settings: Some("{}".to_string()), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "plugin enabled"), CheckStatus::Fail);
        assert_eq!(status_of(&checks, "permission rules"), CheckStatus::Warn);
    }

    #[test]
    fn tmux_problems_are_reported() {
        let facts = DoctorFacts { pane_session_tag: Some(false), focus_events: Some(false), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "session tag"), CheckStatus::Warn);
        assert_eq!(status_of(&checks, "focus events"), CheckStatus::Fail);
    }

    #[test]
    fn a_disabled_login_item_fails_with_where_to_fix_it() {
        let facts = DoctorFacts { launchd: Some(LaunchdState::Disabled), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "login item"), CheckStatus::Fail);
    }

    #[test]
    fn an_unanswered_launchctl_is_unknown_not_a_pass() {
        let facts = DoctorFacts { launchd: Some(LaunchdState::Unknown), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "login item"), CheckStatus::Warn);
        assert!(detail_of(&checks, "login item").contains("did not answer"));
    }

    #[test]
    fn missing_tools_in_the_daemon_environment() {
        let facts = DoctorFacts { status: Ok(report("stamp-1", None)), ..healthy() };
        assert_eq!(status_of(&evaluate(&facts), "daemon tools"), CheckStatus::Warn);
    }

    #[test]
    fn launchctl_disabled_output_parses_both_spellings() {
        let label = LAUNCHD_LABEL;
        assert!(parse_disabled("\t\"dev.dotfiles.thumperd\" => disabled\n", label));
        assert!(parse_disabled("\t\"dev.dotfiles.thumperd\" => true\n", label));
        assert!(!parse_disabled("\t\"dev.dotfiles.thumperd\" => enabled\n", label));
        assert!(!parse_disabled("\t\"other\" => disabled\n", label));
    }

    #[test]
    fn render_puts_one_check_per_line() {
        let text = render(&evaluate(&healthy()));
        assert!(text.lines().all(|line| line.starts_with("ok    ") || line.starts_with("warn  ") || line.starts_with("FAIL  ")), "{text}");
    }

    #[test]
    fn the_cli_log_warns_at_fifty_mebibytes_and_passes_below() {
        let log_of = |bytes: u64| DoctorFacts { cli_log: Some(LogFile { path: PathBuf::from("/home/dev/cli.log"), bytes }), ..healthy() };
        assert_eq!(status_of(&evaluate(&log_of(CLI_LOG_WARN_BYTES - 1)), "cli log"), CheckStatus::Pass);
        let checks = evaluate(&log_of(CLI_LOG_WARN_BYTES));
        assert_eq!(status_of(&checks, "cli log"), CheckStatus::Warn);
        let detail = detail_of(&checks, "cli log");
        assert!(detail.contains("/home/dev/cli.log") && detail.contains("never rotates"), "{detail}");
    }

    #[test]
    fn unreadable_tmux_facts_inside_tmux_warn_instead_of_vanishing() {
        let facts = DoctorFacts { pane_session_tag: None, focus_events: None, ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "session tag"), CheckStatus::Warn);
        assert_eq!(status_of(&checks, "focus events"), CheckStatus::Warn);
        assert!(detail_of(&checks, "focus events").contains("could not read"));
    }

    #[test]
    fn outside_tmux_the_pane_facts_stay_omitted() {
        let facts = DoctorFacts { in_tmux_pane: false, pane_session_tag: None, focus_events: None, ..healthy() };
        let checks = evaluate(&facts);
        assert!(checks.iter().all(|check| check.name != "session tag" && check.name != "focus events"));
    }

    /// Trimmed from a real `launchctl print` while launchd killed every spawn.
    const PRINT_SPAWN_FAILED: &str = "gui/501/dev.dotfiles.thumperd = {\n\tactive count = 0\n\tstate = spawn scheduled\n\n\truns = 7808\n\tlast exit code = 78: EX_CONFIG\n\n\tendpoints = {\n\t\t\"dev.dotfiles.thumperd\" = {\n\t\t\tstate = active\n\t\t}\n\t}\n\tjob state = spawn failed\n}\n";
    const PRINT_RUNNING: &str = "gui/501/dev.dotfiles.thumperd = {\n\tactive count = 1\n\tstate = running\n\n\truns = 1\n\tpid = 8745\n\tlast exit code = (never exited)\n\tjob state = running\n}\n";

    fn job(state: &str, last_exit: Option<&str>) -> LaunchdJob {
        LaunchdJob { state: state.to_string(), last_exit: last_exit.map(str::to_string) }
    }

    #[test]
    fn launchctl_print_reads_the_top_level_job_state_and_last_exit() {
        assert_eq!(parse_job(PRINT_SPAWN_FAILED), Some(job("spawn scheduled", Some("78: EX_CONFIG"))));
        assert_eq!(parse_job(PRINT_RUNNING), Some(job("running", None)));
        assert_eq!(parse_job("gui/501/dev.dotfiles.thumperd = {\n}\n"), None);
    }

    #[test]
    fn the_launchd_state_needs_both_answers_and_a_running_job() {
        let loaded = |text: &str| PrintAnswer::Loaded(text.to_string());
        assert_eq!(launchd_from(Some(false), loaded(PRINT_RUNNING)), LaunchdState::Running);
        assert_eq!(launchd_from(Some(false), loaded(PRINT_SPAWN_FAILED)), LaunchdState::NotRunning(job("spawn scheduled", Some("78: EX_CONFIG"))));
        assert_eq!(launchd_from(Some(false), loaded("unreadable")), LaunchdState::Unknown);
        assert_eq!(launchd_from(None, loaded(PRINT_RUNNING)), LaunchdState::Unknown);
        assert_eq!(launchd_from(Some(true), loaded(PRINT_RUNNING)), LaunchdState::Disabled);
        assert_eq!(launchd_from(Some(true), PrintAnswer::NoAnswer), LaunchdState::Disabled);
        assert_eq!(launchd_from(None, PrintAnswer::NotLoaded), LaunchdState::NotLoaded);
        assert_eq!(launchd_from(Some(false), PrintAnswer::NoAnswer), LaunchdState::Unknown);
    }

    #[test]
    fn a_loaded_agent_that_launchd_cannot_spawn_fails_with_its_state_and_exit() {
        let facts = DoctorFacts { launchd: Some(LaunchdState::NotRunning(job("spawn scheduled", Some("78: EX_CONFIG")))), ..healthy() };
        let checks = evaluate(&facts);
        assert_eq!(status_of(&checks, "login item"), CheckStatus::Fail);
        let detail = detail_of(&checks, "login item");
        assert!(detail.contains("spawn scheduled") && detail.contains("78: EX_CONFIG") && detail.contains("config build --tools"), "{detail}");
    }

    #[test]
    fn a_missing_cli_log_passes() {
        let checks = evaluate(&DoctorFacts { cli_log: None, ..healthy() });
        assert_eq!(status_of(&checks, "cli log"), CheckStatus::Pass);
        assert!(detail_of(&checks, "cli log").contains("no log yet"));
    }

    #[test]
    fn daemon_supplied_text_cannot_carry_terminal_escapes_or_extra_lines() {
        let mut hostile = report("stamp\u{1b}[2J\nFAIL  forged: x", None);
        hostile.daemon.tools[1].name = "aero\u{1b}]0;owned\u{7}".to_string();
        let facts = DoctorFacts { status: Ok(hostile), installed_stamp: None, ..healthy() };
        let text = render(&evaluate(&facts));
        assert!(!text.contains('\u{1b}') && !text.contains('\u{7}'), "{text:?}");
        assert!(!text.lines().any(|line| line.starts_with("FAIL  forged")), "{text:?}");
    }
}
