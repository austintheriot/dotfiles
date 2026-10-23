//! The macOS Focus checker: runs the `thumper-focus` shortcut and reads its
//! result. A check has no deadline, because a check killed while its
//! permission prompt is on screen jams every later check. Only
//! [`SystemFocusChecker::stop`] kills one.

use std::io::{self, Read};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;

use thumper_core::DisplayText;
use thumper_core::system_focus::SystemFocusCheck;

use crate::child::kill_group;
use crate::services::SystemFocusChecker;

/// The shortcut that prints the active Focus mode.
pub const SHORTCUT_NAME: &str = "thumper-focus";
/// The macOS Shortcuts command line tool.
pub const SHORTCUTS_PROGRAM: &str = "/usr/bin/shortcuts";

/// Runs `<program> run thumper-focus`.
#[derive(Debug)]
pub struct ShortcutsFocusChecker {
    program: PathBuf,
    running: Mutex<Running>,
}

#[derive(Debug, Default)]
struct Running {
    pid: Option<u32>,
    stopped: bool,
}

impl ShortcutsFocusChecker {
    /// A checker that runs `program`.
    #[must_use]
    pub fn new(program: PathBuf) -> Self {
        Self { program, running: Mutex::new(Running::default()) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Running> {
        self.running.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn spawn(&self) -> Result<Child, SystemFocusCheck> {
        let mut running = self.lock();
        if running.stopped {
            return Err(failed("the daemon is stopping"));
        }
        let child = Command::new(&self.program)
            .args(["run", SHORTCUT_NAME])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|error| failed(&error.to_string()))?;
        running.pid = Some(child.id());
        Ok(child)
    }
}

impl SystemFocusChecker for ShortcutsFocusChecker {
    fn check(&self) -> SystemFocusCheck {
        let child = match self.spawn() {
            Ok(child) => child,
            Err(check) => return check,
        };
        let result = wait_for_output(child);
        self.lock().pid = None;
        match result {
            Ok((status, stdout, stderr)) => read_exit(status, &stdout, &stderr),
            Err(error) => failed(&error.to_string()),
        }
    }

    fn stop(&self) {
        let mut running = self.lock();
        running.stopped = true;
        if let Some(pid) = running.pid {
            kill_group(pid);
        }
    }
}

/// Reads one finished check. A failure reports the first non-empty stderr
/// line, or `exit <code>` when stderr is empty.
#[must_use]
pub fn parse_check(success: bool, stdout: &[u8], stderr: &[u8]) -> SystemFocusCheck {
    read_result(success, None, stdout, stderr)
}

fn read_exit(status: ExitStatus, stdout: &[u8], stderr: &[u8]) -> SystemFocusCheck {
    let label = status.code().map_or_else(|| "signal".to_string(), |code| code.to_string());
    read_result(status.success(), Some(label), stdout, stderr)
}

fn read_result(success: bool, exit_label: Option<String>, stdout: &[u8], stderr: &[u8]) -> SystemFocusCheck {
    if success {
        let text = String::from_utf8_lossy(stdout);
        let mode = text.trim();
        return if mode.is_empty() { SystemFocusCheck::Empty } else { SystemFocusCheck::Named(DisplayText::new(mode)) };
    }
    let stderr_text = String::from_utf8_lossy(stderr);
    let reason = stderr_text.lines().map(str::trim).find(|line| !line.is_empty()).map_or_else(
        || format!("exit {}", exit_label.as_deref().unwrap_or("unknown")),
        str::to_string,
    );
    failed(&reason)
}

fn failed(reason: &str) -> SystemFocusCheck {
    SystemFocusCheck::Failed(DisplayText::new(reason))
}

fn wait_for_output(mut child: Child) -> io::Result<(ExitStatus, Vec<u8>, Vec<u8>)> {
    let stderr_pipe = child.stderr.take();
    let stderr_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _read = pipe.read_to_end(&mut bytes);
        }
        bytes
    });
    let mut stdout = Vec::new();
    if let Some(mut pipe) = child.stdout.take() {
        pipe.read_to_end(&mut stdout)?;
    }
    let status = child.wait()?;
    let stderr = stderr_reader.join().unwrap_or_default();
    Ok((status, stdout, stderr))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_check_reads_named_empty_and_failed() {
        assert_eq!(parse_check(true, b"Do Not Disturb", b""), SystemFocusCheck::Named(DisplayText::new("Do Not Disturb")));
        assert_eq!(parse_check(true, b"\n", b""), SystemFocusCheck::Empty);
        assert_eq!(
            parse_check(false, b"", b"Error: The shortcut could not be found.\nmore"),
            SystemFocusCheck::Failed(DisplayText::new("Error: The shortcut could not be found."))
        );
    }

    #[test]
    fn parse_check_skips_blank_stderr_lines() {
        assert_eq!(parse_check(false, b"", b"\n  \nreal\n"), SystemFocusCheck::Failed(DisplayText::new("real")));
    }
}
