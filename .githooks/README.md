# Git hooks

The hooks check every commit and push for secrets and against the search list before anything
leaves the author's machine. They need Node (see `engines` in `package.json`) and
[gitleaks](https://github.com/gitleaks/gitleaks) on `PATH`; without either, every hook blocks.

## Set up

```sh
node scripts/bootstrap-hooks.ts
```

The bootstrap points `core.hooksPath` at `.githooks/` of the main worktree as an absolute path, so
every worktree runs the checks of the main worktree, also one whose branch predates the hooks. A
relative value is never kept, and a folder that lacks any runtime file is never installed. A
worktree-level value (`config.worktree`) is made to follow the repository-level value in every live
worktree. A repository-level value that points to another existing hook folder is kept and
reported; `--switch` replaces it. For every live worktree the bootstrap shows the effective value,
its origin and whether the hook entry files exist there, and fails when Git would run no hooks.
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
  rules never take exceptions. Output names the private files by fixed labels (`private list`,
  `private general list`, `private exceptions`), never by their file names.
- Author and committer addresses are scanned like any text; for the author's own configured
  address, which carries the account login, only the general rules and gitleaks apply.
- gitleaks runs with `--ignore-gitleaks-allow`: an inline allow marker never silences a finding.

## Output and exit codes

A finding names list, rule line, class, place and line, never the matched text. A file or ref name
is printed only when the name itself is clean; otherwise it is withheld. Exit codes: 0 clean,
1 findings, 2 blocked because a precondition failed or an internal error occurred.

## Platform texts

Pull request, issue, comment and review texts never pass a Git hook. They go through
`scripts/checked-gh.ts`, run from the main worktree, which checks every text with gitleaks and this
search list and only then calls `gh`:

```sh
node scripts/checked-gh.ts pr create --title "<title>" --body-file <file>
node scripts/checked-gh.ts pr comment <number> --body-file <file>
node scripts/checked-gh.ts pr merge <number> --squash --match-head-commit <sha>
node scripts/checked-gh.ts api --method PATCH <endpoint> --input <file>
```

It takes the arguments of `gh pr`, `gh issue` and `gh api`, with the subcommand of `pr` and `issue`
first. Bodies come from a file; inline bodies, editor, browser, fill from commits, templates and
standard input are refused, and `gh` never gets a terminal to prompt on. Before `gh pr merge`, run
in a checkout of the repository, it also checks the display name of the merging account on that
repository's host, which a squash merge writes as author name, and refuses the merge on a hit
without printing the name. Exit codes: that of `gh` when it ran, 1 for findings (nothing sent), 2 for a refused option or
a failed precondition.

Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`) run `scripts/gh-guard.ts`
before every shell command. It blocks direct `gh pr` and `gh issue` subcommands that write and
writing `gh api` calls (a method other than GET, fields or an input file), and names the checked
command to use instead; read calls such as `gh pr view`, `gh pr list`, `gh run list` and GET
`gh api` pass. It does not parse shell syntax: it judges the words of the whole command line, so a
line that combines `gh` with a writing subcommand or option anywhere is blocked; run the checked
command in a command line of its own. Codex runs project hooks only after the user has trusted
them once.

Which surface is checked where:

| Surface                                                               | Check                                  |
| --------------------------------------------------------------------- | -------------------------------------- |
| files, commit messages, branch and tag names, author addresses        | Git hooks                              |
| pull request, issue, comment and review texts; merging account's name | `scripts/checked-gh.ts`                |
| repository description, topics, organisation profile                  | manual `check-text` run at each change |
