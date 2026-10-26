//! Shared test helpers: a throwaway tmux server and its identity, and a
//! running daemon on a private socket.

#![allow(dead_code)] // Each integration target uses a different subset.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use thumper_core::status::DaemonFacts;
use thumper_core::system_focus::SystemFocusCheck;
use thumper_core::view::PanelViewModel;
use thumper_core::{DisplayText, EpochMs};
use thumper_core::{PaneId, PaneKey, ServerId, SocketPath};
use thumper_daemon::actor::{Daemon, DaemonConfig};
use thumper_daemon::dnd_store::DndStore;
use thumper_daemon::services::{
    AttachRequest, Clock, NoSystemFocus, Presence, PresenceReader, Services, Silent, SystemFocusChecker, ToastPresenter, UnknownFrontmost, UnknownPresence, WindowRaiser,
};
use thumper_daemon::socket::{BindOutcome, ServeOptions, bind};
use thumper_daemon::tmux::Tmux;
pub use dotfiles_test_support::tmux_server::Server;

/// A tmux server with one session, `main`, in a scratch directory.
pub fn tmux_server(label: &str) -> Server {
    let server = Server::new(label);
    server.new_session("main", Path::new("/tmp"));
    server
}

/// The server's identity, read the way the daemon reads it.
pub fn server_id(server: &Server) -> ServerId {
    ServerId {
        socket_path: socket(server),
        pid: server.pid(),
        start_time: server.stdout(&["display-message", "-p", "#{start_time}"]).parse().expect("a start time"),
    }
}

/// The server's socket path as the core type.
pub fn socket(server: &Server) -> SocketPath {
    SocketPath::parse(&server.socket_path()).expect("an absolute socket path")
}

/// The adapter, pointed at the `tmux` on `PATH`.
pub fn adapter() -> Tmux {
    Tmux::new(adapter_binary())
}

/// The `tmux` on `PATH`.
pub fn adapter_binary() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|directory| directory.join("tmux"))
        .find(|candidate| candidate.is_file())
        .expect("tmux on PATH")
}

/// The first pane of `target`, for example `main:0`.
pub fn first_pane(server: &Server, target: &str) -> PaneId {
    let id = server.stdout(&["list-panes", "-t", target, "-F", "#{pane_id}"]);
    PaneId::parse(id.lines().next().expect("a pane")).expect("a pane id")
}

/// A second pane in the window of `target`, running the same long sleep as
/// the harness, so a pane that outlives its test cannot wait on input.
pub fn split(server: &Server, target: &str) -> PaneId {
    let id = server.stdout(&["split-window", "-d", "-t", target, "-P", "-F", "#{pane_id}", "sleep", "600"]);
    PaneId::parse(&id).expect("a pane id")
}

/// A new window in `session`, returning its first pane.
pub fn new_window_in(server: &Server, session: &str) -> PaneId {
    let window = server.new_window(session, Path::new("/tmp"), &[]);
    first_pane(server, &window)
}

/// A new window in `main`, returning its first pane.
pub fn new_window(server: &Server) -> PaneId {
    new_window_in(server, "main")
}

/// Tags `pane` with a session id, as the SessionStart hook does.
pub fn tag(server: &Server, pane: &PaneId, session: &str) {
    let status = server.tmux(&["set-option", "-p", "-t", pane.as_str(), "@thumper_session", session]).status;
    assert!(status.success(), "tagging {}", pane.as_str());
}

/// One pane option, or `""` when unset.
pub fn pane_option(server: &Server, pane: &PaneId, option: &str) -> String {
    server.stdout(&["show-options", "-p", "-v", "-t", pane.as_str(), option])
}

/// One window option of the window holding `pane`, or `""` when unset.
pub fn window_option(server: &Server, pane: &PaneId, option: &str) -> String {
    server.stdout(&["show-options", "-w", "-v", "-t", pane.as_str(), option])
}

/// A key for `pane` on `server`.
pub fn key(server: &Server, pane: &PaneId) -> PaneKey {
    PaneKey { server: server_id(server), pane: pane.clone() }
}

/// A raiser that records what it was asked to do, waits `delay`, and
/// answers `!fail`.
#[derive(Debug, Default)]
pub struct RecordingRaiser {
    pub raises: Mutex<u32>,
    pub attaches: Mutex<Vec<AttachRequest>>,
    pub links: Mutex<Vec<String>>,
    pub fail: bool,
    pub delay: Duration,
}

impl WindowRaiser for RecordingRaiser {
    fn raise(&self) -> bool {
        *self.raises.lock().expect("unpoisoned") += 1;
        std::thread::sleep(self.delay);
        !self.fail
    }

    fn open_terminal(&self, request: &AttachRequest) -> bool {
        self.attaches.lock().expect("unpoisoned").push(request.clone());
        std::thread::sleep(self.delay);
        !self.fail
    }

    fn open_link(&self, url: &str) -> bool {
        self.links.lock().expect("unpoisoned").push(url.to_string());
        std::thread::sleep(self.delay);
        !self.fail
    }
}

/// A presence reader that counts its reads and takes `delay` to answer,
/// like a slow `ioreg`.
#[derive(Debug, Default)]
pub struct SlowPresence {
    pub delay: Duration,
    pub reads: AtomicU32,
}

impl PresenceReader for SlowPresence {
    fn presence(&self) -> Presence {
        self.reads.fetch_add(1, Ordering::SeqCst);
        std::thread::sleep(self.delay);
        Presence::default()
    }
}

/// A presenter that keeps every view and counts every repost.
#[derive(Debug, Default)]
pub struct RecordingPresenter {
    recorded: Mutex<Recorded>,
    changed: Condvar,
}

#[derive(Debug, Default)]
struct Recorded {
    views: Vec<PanelViewModel>,
    reposts: usize,
}

impl ToastPresenter for RecordingPresenter {
    fn present(&self, view: &PanelViewModel) {
        self.recorded.lock().expect("unpoisoned").views.push(view.clone());
        self.changed.notify_all();
    }

    fn repost(&self, _view: &PanelViewModel) {
        self.recorded.lock().expect("unpoisoned").reposts += 1;
        self.changed.notify_all();
    }
}

impl RecordingPresenter {
    /// Waits up to 3 s for a presented view that satisfies `test`.
    pub fn wait_for(&self, test: impl Fn(&PanelViewModel) -> bool) -> PanelViewModel {
        let recorded = self.wait_until("matching view", |recorded| recorded.views.iter().any(&test));
        recorded.views.iter().rev().find(|view| test(view)).cloned().expect("wait_until found one")
    }

    /// Waits up to 3 s until at least `count` reposts arrived.
    pub fn wait_for_reposts(&self, count: usize) {
        drop(self.wait_until(&format!("{count} reposts"), |recorded| recorded.reposts >= count));
    }

    /// How many views were pushed.
    pub fn pushes(&self) -> usize {
        self.recorded.lock().expect("unpoisoned").views.len()
    }

    /// How many reposts arrived.
    pub fn reposts(&self) -> usize {
        self.recorded.lock().expect("unpoisoned").reposts
    }

    fn wait_until(&self, wanted: &str, test: impl Fn(&Recorded) -> bool) -> MutexGuard<'_, Recorded> {
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut recorded = self.recorded.lock().expect("unpoisoned");
        while !test(&recorded) {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "no {wanted} in 3 s; saw {recorded:#?}");
            recorded = self.changed.wait_timeout(recorded, left).expect("unpoisoned").0;
        }
        recorded
    }
}

/// A Focus checker that answers from a script, then repeats `Empty`, and
/// counts its checks.
#[derive(Debug)]
pub struct ScriptedFocus {
    script: Mutex<(VecDeque<SystemFocusCheck>, u32)>,
    checked: Condvar,
}

impl ScriptedFocus {
    /// A checker whose first answers are `answers`.
    pub fn new(answers: impl IntoIterator<Item = SystemFocusCheck>) -> Self {
        ScriptedFocus { script: Mutex::new((answers.into_iter().collect(), 0)), checked: Condvar::new() }
    }

    /// How many checks ran.
    pub fn checks(&self) -> u32 {
        self.script.lock().expect("unpoisoned").1
    }

    /// Waits up to 3 s until at least `count` checks ran.
    pub fn wait_for_checks(&self, count: u32) {
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut script = self.script.lock().expect("unpoisoned");
        while script.1 < count {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "{} checks in 3 s, wanted {count}", script.1);
            script = self.checked.wait_timeout(script, left).expect("unpoisoned").0;
        }
    }
}

impl SystemFocusChecker for ScriptedFocus {
    fn check(&self) -> SystemFocusCheck {
        let mut script = self.script.lock().expect("unpoisoned");
        script.1 += 1;
        self.checked.notify_all();
        script.0.pop_front().unwrap_or(SystemFocusCheck::Empty)
    }

    fn stop(&self) {}
}

/// A Focus checker whose check waits until `stop`, like a check that waits
/// on a permission prompt.
#[derive(Debug, Default)]
pub struct WaitingFocus {
    calls: Mutex<WaitingCalls>,
    changed: Condvar,
}

/// What a [`WaitingFocus`] saw.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct WaitingCalls {
    pub entered: u32,
    pub returned: u32,
    pub stops: u32,
}

impl WaitingFocus {
    /// The calls so far.
    pub fn calls(&self) -> WaitingCalls {
        *self.calls.lock().expect("unpoisoned")
    }

    /// Waits up to `limit` until `test` holds for the calls.
    pub fn wait_until(&self, limit: Duration, test: impl Fn(&WaitingCalls) -> bool) -> WaitingCalls {
        let deadline = Instant::now() + limit;
        let mut calls = self.calls.lock().expect("unpoisoned");
        while !test(&calls) {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "the calls did not match in {limit:?}; saw {calls:?}");
            calls = self.changed.wait_timeout(calls, left).expect("unpoisoned").0;
        }
        *calls
    }
}

impl SystemFocusChecker for WaitingFocus {
    fn check(&self) -> SystemFocusCheck {
        let mut calls = self.calls.lock().expect("unpoisoned");
        calls.entered += 1;
        self.changed.notify_all();
        while calls.stops == 0 {
            calls = self.changed.wait(calls).expect("unpoisoned");
        }
        calls.returned += 1;
        self.changed.notify_all();
        SystemFocusCheck::Failed(DisplayText::new("the daemon is stopping"))
    }

    fn stop(&self) {
        self.calls.lock().expect("unpoisoned").stops += 1;
        self.changed.notify_all();
    }
}

static DAEMON_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Runs daemon tests one at a time. Hold the guard for the whole test.
///
/// Sixteen daemons at once push the adapter's tmux calls past their 1 s
/// limit, which drops a pane-state write or fails a focus plan. The cause is
/// the size of the target's `deps` directory, not the tests: on the
/// development host one process spawn from a test binary measured 20 ms
/// from a small directory and 650 ms from a `deps` directory of 280,000
/// files. A parallel run failed 5 of 5 times from a `deps` directory of
/// 24,000 files and passed 5 of 5 from a fresh one.
pub async fn one_daemon_at_a_time() -> tokio::sync::MutexGuard<'static, ()> {
    DAEMON_TESTS.lock().await
}

/// What a test may change about the daemon it starts.
pub struct DaemonSetup {
    pub presence: Arc<dyn PresenceReader>,
    pub raiser: Arc<RecordingRaiser>,
    pub config: DaemonConfig,
    /// The tmux binary the adapter runs. `None` means the `tmux` on `PATH`.
    pub tmux_binary: Option<PathBuf>,
    pub clock: Clock,
    pub system_focus: Arc<dyn SystemFocusChecker>,
}

/// The time every test clock starts at.
pub const TEST_START_MS: i64 = 1_760_500_000_000;

/// A test clock that stands still until the test steps it.
#[derive(Debug, Clone)]
pub struct SteppedClock(Arc<AtomicI64>);

impl Default for SteppedClock {
    fn default() -> Self {
        SteppedClock(Arc::new(AtomicI64::new(TEST_START_MS)))
    }
}

impl SteppedClock {
    /// Moves the clock forward by `millis`.
    pub fn step(&self, millis: i64) {
        self.0.fetch_add(millis, Ordering::SeqCst);
    }

    /// The clock for [`DaemonSetup::clock`].
    pub fn clock(&self) -> Clock {
        let millis = Arc::clone(&self.0);
        Arc::new(move || EpochMs(millis.load(Ordering::SeqCst)))
    }
}

impl Default for DaemonSetup {
    fn default() -> Self {
        DaemonSetup {
            presence: Arc::new(UnknownPresence),
            raiser: Arc::new(RecordingRaiser::default()),
            config: DaemonConfig { serve: ServeOptions { line_timeout: Duration::from_millis(500), ..ServeOptions::default() }, ..DaemonConfig::default() },
            tmux_binary: None,
            clock: SteppedClock::default().clock(),
            system_focus: Arc::new(NoSystemFocus),
        }
    }
}

const STUB_WARM_UP: &str = "THUMPER_STUB_WARM_UP";

/// A tmux stand-in in `directory` that runs the shell text `before`, then
/// the real tmux with the same arguments. The adapter calls
/// `tmux -u -S <socket> <command> ...`, so `$4` is the tmux command and
/// `$DIR` is `directory`.
///
/// macOS assesses a new executable on its first exec, so one untimed
/// warm-up exec pays that cost before the daemon's 1 s limit applies.
pub fn tmux_stub(directory: &Path, before: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = directory.join("tmux-stub");
    let real = adapter_binary();
    let body = format!("#!/bin/sh\n[ -n \"${STUB_WARM_UP}\" ] && exit 0\nDIR='{}'\n{before}\nexec '{}' \"$@\"\n", directory.display(), real.display());
    std::fs::write(&path, body).expect("the stub is writable");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("the stub is executable");
    let warmed = std::process::Command::new(&path).env(STUB_WARM_UP, "1").status().expect("the stub runs");
    assert!(warmed.success(), "the warm-up exec of {} failed", path.display());
    path
}

/// An executable stand-in in `directory` that runs the shell text `body`.
/// `$DIR` is `directory`. One untimed warm-up exec pays the macOS
/// first-exec assessment, as in [`tmux_stub`].
pub fn script_stub(directory: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = directory.join(name);
    let text = format!("#!/bin/sh\n[ -n \"${STUB_WARM_UP}\" ] && exit 0\nDIR='{}'\n{body}\n", directory.display());
    std::fs::write(&path, text).expect("the stub is writable");
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("the stub is executable");
    let warmed = std::process::Command::new(&path).env(STUB_WARM_UP, "1").status().expect("the stub runs");
    assert!(warmed.success(), "the warm-up exec of {} failed", path.display());
    path
}

/// A running daemon on a private socket, a tmux server, and recorders.
pub struct DaemonWorld {
    pub daemon: Daemon,
    pub socket: PathBuf,
    pub presenter: Arc<RecordingPresenter>,
    pub raiser: Arc<RecordingRaiser>,
    pub server: Server,
    pub dnd_path: PathBuf,
    pub scratch: tempfile::TempDir,
}

fn scratch_directory() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("an-").tempdir_in("/tmp").expect("a directory under /tmp")
}

/// Starts a daemon whose tmux adapter points at a fresh tmux server.
pub fn spawn_daemon(label: &str) -> DaemonWorld {
    spawn_daemon_with(label, scratch_directory(), DaemonSetup::default())
}

/// Starts a daemon with its state in `scratch`, which may hold a DND file already.
pub fn spawn_daemon_in(label: &str, scratch: tempfile::TempDir) -> DaemonWorld {
    spawn_daemon_with(label, scratch, DaemonSetup::default())
}

/// Starts a daemon with `setup` in a fresh scratch directory.
pub fn spawn_daemon_setup(label: &str, setup: DaemonSetup) -> DaemonWorld {
    spawn_daemon_with(label, scratch_directory(), setup)
}

/// Starts a daemon with its state in `scratch` and the services `setup` names.
pub fn spawn_daemon_with(label: &str, scratch: tempfile::TempDir, setup: DaemonSetup) -> DaemonWorld {
    let socket = scratch.path().join("run/thumper.sock");
    let dnd_path = scratch.path().join("state/dnd.json");
    let presenter = Arc::new(RecordingPresenter::default());
    let services = Arc::new(Services {
        tmux: Some(setup.tmux_binary.map_or_else(adapter, Tmux::new)),
        raiser: setup.raiser.clone(),
        presenter: presenter.clone(),
        frontmost: Arc::new(UnknownFrontmost),
        presence: setup.presence,
        sound: Arc::new(Silent),
        dnd_store: DndStore::new(dnd_path.clone()),
        clock: setup.clock,
        facts: DaemonFacts { stamp: "stamp-test".to_string(), started_ms: EpochMs(1_760_499_000_000), tools: Vec::new() },
        system_focus: setup.system_focus,
    });
    let BindOutcome::Bound(listener) = bind(&socket).expect("binds") else { panic!("nothing else runs here") };
    let daemon = Daemon::start(services, listener, setup.config);
    DaemonWorld { daemon, socket, presenter, raiser: setup.raiser, server: tmux_server(label), dnd_path, scratch }
}

/// A presenter that panics, which ends the actor task.
#[derive(Debug, Default)]
pub struct PanickingPresenter;

impl ToastPresenter for PanickingPresenter {
    fn present(&self, _view: &PanelViewModel) {
        panic!("the test presenter panics on purpose");
    }

    fn repost(&self, _view: &PanelViewModel) {}
}

/// Starts a daemon without tmux that shows views through `presenter`. Keep
/// the scratch directory alive while the daemon runs.
pub fn spawn_headless_daemon(presenter: Arc<dyn ToastPresenter>) -> (Daemon, tempfile::TempDir) {
    let scratch = scratch_directory();
    let setup = DaemonSetup::default();
    let services = Arc::new(Services {
        tmux: None,
        raiser: setup.raiser,
        presenter,
        frontmost: Arc::new(UnknownFrontmost),
        presence: setup.presence,
        sound: Arc::new(Silent),
        dnd_store: DndStore::new(scratch.path().join("state/dnd.json")),
        clock: setup.clock,
        facts: DaemonFacts { stamp: "stamp-test".to_string(), started_ms: EpochMs(1_760_499_000_000), tools: Vec::new() },
        system_focus: setup.system_focus,
    });
    let BindOutcome::Bound(listener) = bind(&scratch.path().join("run/thumper.sock")).expect("binds") else { panic!("nothing else runs here") };
    (Daemon::start(services, listener, setup.config), scratch)
}

/// Sends one line and returns the reply as JSON, or `Null` when the
/// daemon closed with no reply.
pub async fn send_line(socket: &Path, line: String) -> serde_json::Value {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut stream = tokio::net::UnixStream::connect(socket).await.expect("connects");
    stream.write_all(format!("{line}\n").as_bytes()).await.expect("writes");
    let mut reply = String::new();
    tokio::time::timeout(Duration::from_secs(2), BufReader::new(stream).read_line(&mut reply)).await.expect("in time").expect("reads");
    serde_json::from_str(&reply).unwrap_or(serde_json::Value::Null)
}

/// An agent event line from `pane` on `server`, in the wire fixture's shape.
pub fn agent_line(server: &Server, pane: &PaneId, number: u32, session: &str, prompt: &str, event: serde_json::Value) -> String {
    let id = server_id(server);
    serde_json::json!({
        "type": "agent", "v": 1,
        "event_id": format!("{number:026}"),
        "sent_at_ms": TEST_START_MS + i64::from(number),
        "origin": {
            "agent": "claude_code", "session": session, "prompt": prompt,
            "pane": { "server": { "socket_path": id.socket_path.as_path(), "pid": id.pid, "start_time": id.start_time }, "pane": pane.as_str() },
            "window": { "index": 0, "name": "main" },
            "session_title": "Fix sync retry",
            "cwd": "/tmp"
        },
        "event": event
    })
    .to_string()
}

/// A control line.
pub fn control_line(number: u32, control: serde_json::Value) -> String {
    serde_json::json!({ "type": "control", "v": 1, "event_id": format!("{number:026}"), "sent_at_ms": TEST_START_MS + i64::from(number), "control": control })
        .to_string()
}

/// A query line.
pub fn query_line(number: u32, query: &str) -> String {
    serde_json::json!({ "type": "query", "v": 1, "event_id": format!("{number:026}"), "query": query }).to_string()
}

/// The session ids a `status` reply lists.
pub fn status_sessions(reply: &serde_json::Value) -> Vec<String> {
    reply["data"]["sessions"].as_array().map_or_else(Vec::new, |rows| rows.iter().filter_map(|row| row["session"].as_str().map(str::to_string)).collect())
}

/// Asks for `status` every 50 ms until `wanted` holds for the reply, for up
/// to 3 s, and returns that reply.
pub async fn status_until(socket: &Path, wanted: impl Fn(&serde_json::Value) -> bool) -> serde_json::Value {
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut number = 9_000;
    loop {
        number += 1;
        let reply = send_line(socket, query_line(number, "status")).await;
        if wanted(&reply) {
            return reply;
        }
        assert!(Instant::now() < deadline, "no matching status in 3 s; last {reply}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Polls `read` until it returns `expected`, for up to 3 s. tmux options
/// change on the worker thread, which has no hook a test can wait on.
pub fn eventually(expected: &str, read: impl Fn() -> String) {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let value = read();
        if value == expected {
            return;
        }
        assert!(Instant::now() < deadline, "still {value:?}, wanted {expected:?}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// The socket path of `server` as a `PathBuf`, for `AttachRequest` checks.
pub fn socket_of(server: &Server) -> PathBuf {
    server.socket_path()
}
