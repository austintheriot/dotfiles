//! `config reload` links `~/.claude/settings.json` to this machine's tracked
//! settings file.
//!
//! Claude Code reads one user settings file and writes back into it, so the
//! file cannot be assembled from parts. Each machine instead keeps a whole
//! file under version control and `settings.json` is a symlink to it:
//!
//! - `~/.claude/local/settings-work.json`, tracked by the private `config-gl`
//!   repo, on a work machine
//! - `~/.claude/settings-personal.json`, tracked by the public `config` repo,
//!   everywhere else
//!
//! The work file wins when both exist, because the public repo, and with it
//! the personal file, is checked out on the work machine too.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const WORK_TARGET: &str = "local/settings-work.json";
const PERSONAL_TARGET: &str = "settings-personal.json";

fn claude_dir(home: &Path) -> PathBuf {
    home.join(".claude")
}

fn settings(home: &Path) -> PathBuf {
    claude_dir(home).join("settings.json")
}

fn write_work(home: &Path, text: &str) {
    let path = claude_dir(home).join(WORK_TARGET);
    std::fs::create_dir_all(path.parent().expect("the work file has a parent"))
        .expect("the local directory");
    std::fs::write(path, text).expect("the work file");
}

fn write_personal(home: &Path, text: &str) {
    std::fs::create_dir_all(claude_dir(home)).expect("the claude directory");
    std::fs::write(claude_dir(home).join(PERSONAL_TARGET), text).expect("the personal file");
}

fn reload(home: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_config-cli"))
        .arg("reload")
        .env("HOME", home)
        .env_remove("TMUX")
        .output()
        .expect("the binary runs")
}

fn link_target(home: &Path) -> PathBuf {
    std::fs::read_link(settings(home)).expect("settings.json is a symlink")
}

#[test]
fn a_work_machine_links_to_the_work_file() {
    let home = tempfile::tempdir().expect("a fixture home");
    write_work(home.path(), "work\n");

    let run = reload(home.path());

    assert!(run.status.success(), "reload succeeds: {run:?}");
    assert_eq!(link_target(home.path()), Path::new(WORK_TARGET));
    assert_eq!(
        std::fs::read_to_string(settings(home.path())).expect("the link resolves"),
        "work\n"
    );
}

#[test]
fn the_work_file_wins_when_both_files_exist() {
    let home = tempfile::tempdir().expect("a fixture home");
    write_work(home.path(), "work\n");
    write_personal(home.path(), "personal\n");

    reload(home.path());

    assert_eq!(link_target(home.path()), Path::new(WORK_TARGET));
}

#[test]
fn a_machine_without_the_work_file_links_to_the_personal_file() {
    let home = tempfile::tempdir().expect("a fixture home");
    write_personal(home.path(), "personal\n");

    reload(home.path());

    assert_eq!(link_target(home.path()), Path::new(PERSONAL_TARGET));
}

#[test]
fn a_stale_link_is_repointed() {
    let home = tempfile::tempdir().expect("a fixture home");
    write_work(home.path(), "work\n");
    write_personal(home.path(), "personal\n");
    std::os::unix::fs::symlink(PERSONAL_TARGET, settings(home.path())).expect("a stale link");

    reload(home.path());

    assert_eq!(link_target(home.path()), Path::new(WORK_TARGET));
}

#[test]
fn a_regular_settings_file_is_never_replaced() {
    let home = tempfile::tempdir().expect("a fixture home");
    write_work(home.path(), "work\n");
    std::fs::write(settings(home.path()), "unmanaged\n").expect("a regular settings file");

    let run = reload(home.path());

    assert!(run.status.success(), "reload still succeeds: {run:?}");
    let metadata = std::fs::symlink_metadata(settings(home.path())).expect("settings.json exists");
    assert!(
        metadata.file_type().is_file(),
        "settings.json is still a regular file"
    );
    assert_eq!(
        std::fs::read_to_string(settings(home.path())).expect("readable"),
        "unmanaged\n"
    );
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        stderr.contains("settings.json") && stderr.contains(WORK_TARGET),
        "stderr names the file and where to move it: {stderr:?}"
    );
}

#[test]
fn a_machine_with_neither_file_is_left_alone() {
    let home = tempfile::tempdir().expect("a fixture home");
    std::fs::create_dir_all(claude_dir(home.path())).expect("the claude directory");

    let run = reload(home.path());

    assert!(run.status.success(), "reload succeeds: {run:?}");
    assert!(
        std::fs::symlink_metadata(settings(home.path())).is_err(),
        "no settings.json is created"
    );
}
