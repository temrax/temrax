# Claude Code in Temrax

Hand-written adapter for Claude Code. The rules are in the start text:

@../AGENTS.md

## Claude Code additions

- Open each package in its own worktree session; the branch prefix is `claude/`.
- Read denies for secret and identity files are set in `.claude/settings.json`; personal settings
  belong in `.claude/settings.local.json`, which Git ignores.
