//! The Focus checker against stand-in scripts for `/usr/bin/shortcuts`.

mod support;

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::mpsc;
use std::time::{Duration, Instant};

use support::script_stub;
use thumper_core::DisplayText;
use thumper_core::system_focus::SystemFocusCheck;
use thumper_daemon::services::SystemFocusChecker;
use thumper_daemon::system_focus::ShortcutsFocusChecker;

fn check_with(body: &str) -> SystemFocusCheck {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let program = script_stub(directory.path(), "shortcuts", body);
    ShortcutsFocusChecker::new(program).check()
}

#[test]
fn the_checker_reads_a_named_focus() {
    assert_eq!(check_with("echo Work"), SystemFocusCheck::Named(DisplayText::new("Work")));
}

#[test]
fn the_checker_reads_no_focus() {
    assert_eq!(check_with("exit 0"), SystemFocusCheck::Empty);
}

#[test]
fn the_checker_reports_a_failure_with_stderr() {
    assert_eq!(check_with("echo nope >&2; exit 1"), SystemFocusCheck::Failed(DisplayText::new("nope")));
}

#[test]
fn a_failure_without_stderr_names_the_exit_code() {
    assert_eq!(check_with("exit 3"), SystemFocusCheck::Failed(DisplayText::new("exit 3")));
}

#[test]
fn a_missing_program_is_a_failure() {
    let checker = ShortcutsFocusChecker::new("/nonexistent/shortcuts".into());
    assert!(matches!(checker.check(), SystemFocusCheck::Failed(_)));
}

#[test]
fn the_checker_passes_run_and_the_shortcut_name() {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let program = script_stub(directory.path(), "shortcuts", "echo \"$@\" > \"$DIR/args\"");
    ShortcutsFocusChecker::new(program).check();
    let args = std::fs::read_to_string(directory.path().join("args")).expect("the stub wrote its arguments");
    assert_eq!(args.trim(), "run thumper-focus");
}

#[test]
fn stop_with_no_check_running_does_nothing_and_can_repeat() {
    let checker = ShortcutsFocusChecker::new("/nonexistent/shortcuts".into());
    checker.stop();
    checker.stop();
}

#[test]
fn a_check_after_stop_fails_at_once_and_runs_nothing() {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let program = script_stub(directory.path(), "shortcuts", "touch \"$DIR/ran\"");
    let checker = ShortcutsFocusChecker::new(program);
    checker.stop();
    let started = Instant::now();
    let result = checker.check();
    assert!(started.elapsed() < Duration::from_secs(2), "the check took {:?}", started.elapsed());
    assert!(matches!(result, SystemFocusCheck::Failed(_)), "got {result:?}");
    assert!(!directory.path().join("ran").exists(), "the check spawned the program after stop");
}

struct KillOnDrop<'a>(&'a Path);

impl Drop for KillOnDrop<'_> {
    fn drop(&mut self) {
        if let Ok(text) = std::fs::read_to_string(self.0) {
            let _ = Command::new("/bin/kill").args(["-KILL", text.trim()]).status();
        }
    }
}

fn is_alive(pid: &str) -> bool {
    Command::new("/bin/kill").args(["-0", pid]).output().expect("kill runs").status.success()
}

#[test]
fn stop_kills_a_waiting_check_and_its_children() {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let child_file = directory.path().join("child");
    let _cleanup = KillOnDrop(&child_file);
    let program = script_stub(directory.path(), "shortcuts", "sleep 600 &\necho $! > \"$DIR/child\"\nwait");
    let checker = Arc::new(ShortcutsFocusChecker::new(program));
    let (sender, receiver) = mpsc::channel();
    let running = Arc::clone(&checker);
    let thread = std::thread::spawn(move || sender.send(running.check()).expect("the receiver lives"));

    let deadline = Instant::now() + Duration::from_secs(5);
    while std::fs::read_to_string(&child_file).map_or(true, |text| text.trim().is_empty()) {
        assert!(Instant::now() < deadline, "the stub never started its child");
        std::thread::sleep(Duration::from_millis(10));
    }
    let child_pid = std::fs::read_to_string(&child_file).expect("the child pid").trim().to_string();
    assert!(is_alive(&child_pid), "the grandchild runs before stop");

    checker.stop();
    checker.stop();

    let result = receiver.recv_timeout(Duration::from_secs(2)).expect("the check returned within 2 s of stop");
    assert!(matches!(result, SystemFocusCheck::Failed(_)), "got {result:?}");
    thread.join().expect("the check thread ends");
    let deadline = Instant::now() + Duration::from_secs(2);
    while is_alive(&child_pid) {
        assert!(Instant::now() < deadline, "the grandchild survived stop");
        std::thread::sleep(Duration::from_millis(20));
    }
}
