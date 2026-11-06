//! Links `~/.claude/settings.json` to this machine's tracked settings file.
//!
//! Claude Code reads one user settings file and writes back into it, so the
//! file cannot be generated from parts without losing those writes. Each
//! machine keeps a whole file under version control instead, and
//! `settings.json` is a symlink to it. Measured 2026-11-06: Claude Code
//! writes through the link and leaves it in place.
//!
//! The work file is tracked by the private `config-gl` repo, the personal
//! file by the public `config` repo. The work file wins when both exist,
//! because the public repo is checked out on the work machine too.

use std::path::{Path, PathBuf};

const WORK_TARGET: &str = "local/settings-work.json";
const PERSONAL_TARGET: &str = "settings-personal.json";

/// What occupies `~/.claude/settings.json` right now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Occupant {
    Absent,
    Link(PathBuf),
    /// A regular file or a directory: something a person may have edited,
    /// which this step must never replace.
    Unmanaged,
}

/// The snapshot `plan` decides from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Observed {
    pub(crate) occupant: Occupant,
    pub(crate) work_exists: bool,
    pub(crate) personal_exists: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Plan {
    Link { target: PathBuf },
    AlreadyLinked,
    NoTrackedFile,
    Refuse { target: PathBuf },
}

pub(crate) fn plan(observed: &Observed) -> Plan {
    let Some(target) = chosen_target(observed) else {
        return Plan::NoTrackedFile;
    };
    match &observed.occupant {
        Occupant::Link(current) if *current == target => Plan::AlreadyLinked,
        Occupant::Absent | Occupant::Link(_) => Plan::Link { target },
        Occupant::Unmanaged => Plan::Refuse { target },
    }
}

fn chosen_target(observed: &Observed) -> Option<PathBuf> {
    if observed.work_exists {
        Some(PathBuf::from(WORK_TARGET))
    } else if observed.personal_exists {
        Some(PathBuf::from(PERSONAL_TARGET))
    } else {
        None
    }
}

pub(crate) fn observe(claude_dir: &Path) -> Observed {
    let settings = claude_dir.join("settings.json");
    let occupant = match std::fs::symlink_metadata(&settings) {
        Err(_) => Occupant::Absent,
        Ok(metadata) if metadata.file_type().is_symlink() => {
            std::fs::read_link(&settings).map_or(Occupant::Unmanaged, Occupant::Link)
        }
        Ok(_) => Occupant::Unmanaged,
    };
    Observed {
        occupant,
        work_exists: claude_dir.join(WORK_TARGET).is_file(),
        personal_exists: claude_dir.join(PERSONAL_TARGET).is_file(),
    }
}

/// Creates the link beside `settings.json` under a temporary name, then
/// renames it over the old link, so Claude Code never reads a moment with
/// no settings file.
pub(crate) fn link(claude_dir: &Path, target: &Path) -> std::io::Result<()> {
    let settings = claude_dir.join("settings.json");
    let staging = claude_dir.join(format!(".settings.json.link-{}", std::process::id()));
    std::os::unix::fs::symlink(target, &staging)?;
    std::fs::rename(&staging, &settings).inspect_err(|_| {
        let _ = std::fs::remove_file(&staging);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn observed(occupant: Occupant, work_exists: bool, personal_exists: bool) -> Observed {
        Observed {
            occupant,
            work_exists,
            personal_exists,
        }
    }

    fn work() -> PathBuf {
        PathBuf::from(WORK_TARGET)
    }

    fn personal() -> PathBuf {
        PathBuf::from(PERSONAL_TARGET)
    }

    #[test]
    fn the_work_file_is_chosen_over_the_personal_file() {
        assert_eq!(
            plan(&observed(Occupant::Absent, true, true)),
            Plan::Link { target: work() }
        );
    }

    #[test]
    fn the_personal_file_is_chosen_without_the_work_file() {
        assert_eq!(
            plan(&observed(Occupant::Absent, false, true)),
            Plan::Link { target: personal() }
        );
    }

    #[test]
    fn a_correct_link_needs_nothing() {
        assert_eq!(
            plan(&observed(Occupant::Link(work()), true, false)),
            Plan::AlreadyLinked
        );
    }

    #[test]
    fn a_stale_link_is_relinked() {
        assert_eq!(
            plan(&observed(Occupant::Link(personal()), true, true)),
            Plan::Link { target: work() }
        );
    }

    #[test]
    fn an_unmanaged_file_is_refused() {
        assert_eq!(
            plan(&observed(Occupant::Unmanaged, true, false)),
            Plan::Refuse { target: work() }
        );
    }

    #[test]
    fn no_tracked_file_leaves_even_an_unmanaged_file_alone() {
        assert_eq!(
            plan(&observed(Occupant::Unmanaged, false, false)),
            Plan::NoTrackedFile
        );
    }

    #[test]
    fn replanning_after_a_link_is_a_no_op() {
        let first = plan(&observed(Occupant::Absent, true, true));
        let Plan::Link { target } = first else {
            panic!("expected a link plan, got {first:?}");
        };
        assert_eq!(
            plan(&observed(Occupant::Link(target), true, true)),
            Plan::AlreadyLinked
        );
    }
}
