# Git hooks

The hooks check every commit and push for secrets and against the search list before anything
leaves the author's machine. They need Node (see `engines` in `package.json`) and
[gitleaks](https://github.com/gitleaks/gitleaks) on `PATH`; without either, every hook blocks.

## Set up

```sh
node scripts/bootstrap-hooks.ts
```

The bootstrap points `core.hooksPath` at `.githooks/` of the main worktree, so every worktree runs
the checks of the base it branched from, and verifies the value with
`git config --show-origin --get-all core.hooksPath`. A worktree-level value (`config.worktree`)
is made to follow the repository-level value. A repository-level value that points to another
existing hook folder is kept and reported; `--switch` replaces it and fixes every live worktree.
`--check` changes nothing and exits 1 when the state is not right. The Claude Code `SessionStart`
hook and the Codex local environment run the bootstrap for every new session or worktree.

## What runs where

| Hook                             | Checks                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pre-commit`, `pre-merge-commit` | gitleaks over the staged changes; every staged file name and content against the search list and gitleaks                                                                                                                                              |
| `commit-msg`                     | the whole message against the search list and gitleaks                                                                                                                                                                                                 |
| `pre-push`                       | ref names; no update or deletion of an existing remote tag, no non-fast-forward update, no unknown remote state; for every commit the destination does not have: message, author and committer address (a GitHub `noreply` address), names and content |

`temrax-hook.ts check-text <file>` checks a text that no hook sees, and
`temrax-hook.ts scan-history <revision>...` checks every commit reachable from the revisions as a
push to an empty destination would; CI runs it over the whole history with the general part.

## Search list

- `lists/general.txt`: the general part, patterns only, one rule per line:
  `<class> <flags> <pattern>` with flags `i` or `-` and a JavaScript regular expression.
- `lists/exceptions.txt`: literal words with a reason; a general match whose full text is listed
  is not a hit. A ticket-class (Z8) match inside a full requirement ID (`REQ-`, a prefix of two to
  five capitals, three digits) is not a hit either; the bare form still is.
- A private part is read when the local Git key `temrax.privateCheck` names a file in the same
  format. Its folder may also hold a `general.txt` and an `exceptions.txt`. With the key unset
  only the general part runs; with the key set and its file missing, every hook blocks. Private
  rules never take exceptions.

## Output and exit codes

A finding names list, rule line, class, place and line, never the matched text. A file or ref name
is printed only when the name itself is clean; otherwise it is withheld. Exit codes: 0 clean,
1 findings, 2 blocked because a precondition failed or an internal error occurred.
