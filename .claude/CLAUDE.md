@~/.agents/AGENTS.md

# Claude Code only

The shared instructions above live in `~/.agents/AGENTS.md`. Edit that file, not this one, for anything that is not specific to Claude Code.

- Claude Code loads `~/.claude/rules/core-practices.md` in every session, and loads a language rule file when a Read, Write, or Edit touches a file that matches its `paths:` glob. `paths:` is the only frontmatter key Claude Code reads.
- Stop hook at `~/.claude/hooks/notify.sh` fires a macOS notification when a turn ends, suppressed if the active tmux pane in the frontmost Alacritty window is the one running Claude.
