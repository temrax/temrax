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

| Hook                             | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pre-commit`, `pre-merge-commit` | gitleaks over the staged changes; every staged file name and content against the search list and gitleaks                                                                                                                                                                                                                                                                                                                                      |
| `commit-msg`                     | the whole message against the search list and gitleaks                                                                                                                                                                                                                                                                                                                                                                                         |
| `pre-push`                       | ref names; no update or deletion of an existing remote tag, no non-fast-forward update, no unknown remote state; the record refs below (Record refs); for every commit the destination does not have: message, author and committer address (a GitHub `noreply` address), names and content; for every annotated tag a pushed ref names, nested ones included: name, headers, tagger (a GitHub `noreply` address) and message (Annotated tags) |

### Record refs

The gate in the merge queue run judges from records published below `refs/temrax/`
([published records](../docs/design/published-records.md)); `lib/record-refs.ts` lists them. For a
push to a ref below `refs/temrax/` the pre-push hook adds:

- only the five record refs take an update: `refs/temrax/approvals`, `refs/temrax/choices`,
  `refs/temrax/contracts`, `refs/temrax/results` and `refs/temrax/verdicts`; any other ref there
  is refused (`record-ref-unlisted`), reports, acceptances and decisions included;
- a record ref is never deleted (`record-ref-deletion`): the stores only grow; the rules for every
  ref still hold, so only a fast-forward update passes;
- a record ref takes a commit only; a ref to a blob, a tree or a tag is refused
  (`record-commit-form`);
- every commit a record ref's update brings is in its store's form, in place of the `noreply` rule:
  a tree of regular blobs (mode `100644`), each named by the SHA-256 of its own bytes, at most one
  parent, author and committer exactly `Temrax verify <verify@temrax.invalid>`, and exactly the
  store's message (`temrax plan approval`, `temrax contract-choice`, `temrax contract revision`,
  `temrax role-result`, `temrax verdict`) with its line end and nothing else (`record-commit-form`). The commits checked
  are those the update adds to the record ref: its whole chain for a new record ref, every commit
  after its old tip for an update, each also when the destination already holds it under another
  ref. The chain is followed by the parents the raw commits name, down to the old tip or to a
  commit without a parent, so a walk Git cuts short (a shallow boundary) refuses the update instead
  of hiding a commit. On every other ref that identity stays refused like any address that is no
  `noreply` address;
- every record blob is checked like any file: its name and content against the search list and
  gitleaks, with one exemption. A verdict or role result names its router job by a UUID Temrax
  makes itself (`job.id`), which is no session or thread identifier. So on `refs/temrax/verdicts`
  and `refs/temrax/results`, when a blob is exactly a record of that store's kind (exact UTF-8, read
  by the record reader, its canonical text), a match of the UUID class (Z12) that lies wholly inside
  the value of `job.id` is not a hit, for the general and the private part alike. The same UUID
  anywhere else in the blob, a blob that is not exactly such a record, another ref, every other
  rule class and gitleaks are checked as before. For this the hook loads the record reader from
  `packages/schema/src/`: a change there changes the hook too, which is why `packages/schema` is
  in the review paths of the configuration.

For every ref, the record refs included, the pushed object must be a commit, or for a branch or tag
an annotated tag of one (`object-not-commit`): a ref to a blob or a tree would bring content no
commit check reads. A new branch or tag counts as already known only the commits the destination
advertises outside `refs/temrax/`, so a record commit it brings is checked by the `noreply` rule.

### Annotated tags

An annotated tag is an object of its own with text beside the commit it names. When the object a
push puts on a ref (a tag or a branch) is an annotated tag, the pre-push hook checks that tag
object and, when it names another tag object (a nested tag, a tag of a tag), that one too, and so
on down to the commit. Each tag object is checked whether or not the destination already holds it,
and in addition to the commits the push brings, which are checked as before:

- the message, everything after the headers (a signature appended to it included), against the
  search list (general and private part) and gitleaks; the squash suffix exemption of commit
  messages does not apply to it;
- the tag's own name in its `tag` header (place `name in tag <id>`), and every header line beyond
  `object`, `type`, `tag` and the `tagger` line directly after `tag` (place `header of tag <id>`),
  against the search list and gitleaks; a `tagger` line anywhere else is such a further header;
- the tagger, by the rule for a commit's author and committer: its address must be a GitHub
  `noreply` address or GitHub's service address `noreply@github.com`, both compared without case
  (`noreply-address`, class S0). A tag object without a `tagger` line directly after its `tag`
  header, or with a tagger line not in Git's form `tagger <name> <<address>> <seconds> <zone>`,
  fails that rule; such a line is scanned whole against the whole search list and gitleaks (place
  `tagger of tag <id>`), with no own-identity exemption;
- the tagger's address and name, each against the search list and gitleaks. As for a commit's
  author, the own configured address (`user.email`, compared without case) is scanned with the
  general rules and gitleaks only. The tagger name of the own configured identity, the name exactly
  equal to `user.name` as stored with the own address, is identity metadata in the same way: the
  general rules and gitleaks only. The comparison is exact: the stored value is not trimmed (a
  configured name with a space Git trims when it writes the tagger is another name), and a stored
  name or a tag object that is not exact UTF-8 names no own identity, because a text decoded with
  replacements is not its bytes. Any other name, also the own name with another address, gets the
  whole list.

The rule for every ref above comes first: a pushed tag object that Git cannot follow down to a
commit, among them one whose first headers are out of order or whose `type` header names another
type than the object it names has, is refused by `object-not-commit` (exit 1), and no text of its
chain is read; a chain with such a tag object further down counts the same. For a tag object that passes it, the hook reads the headers itself: first three headers that
are not `object`, `type` and `tag` in that order, or a `type` header that differs from the type of
the object it names, still block the push (exit 2), as a second guard. A finding
names its place by the first twelve hex digits of the tag object's ID (`message of tag <id>`,
`name in tag <id>`, `header of tag <id>`, `tagger of tag <id>`, `tagger address of tag <id>`,
`tagger name of tag <id>`) and never prints the tag's text.

A lightweight tag has no tag object: it is a ref to a commit and is checked like any ref to a
commit, unchanged.

`temrax-hook.ts check-text <file>` checks a text that no hook sees, and
`temrax-hook.ts scan-history <revision>...` checks every commit reachable from the revisions as a
push to an empty destination would, without the tag objects (Annotated tags); CI runs it over the
whole history with the general part.

GitHub ends the subject of a squash merge with ` (#<number>)`. In a commit message, the pull
request number class (Z10) skips exactly that suffix, once, at the end of line 1; every other rule
still reads it, and the same text anywhere else is a hit.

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
- Author, committer and tagger addresses are scanned like any text; for the author's own configured
  address, which carries the account login, only the general rules and gitleaks apply, and so for
  the tagger name of the own configured identity (Annotated tags).
- gitleaks runs with `--ignore-gitleaks-allow`: an inline allow marker never silences a finding.

## Output and exit codes

A finding names list, rule line, class, place and line, never the matched text. A file or ref name
is printed only when the name itself is clean; otherwise it is withheld. Exit codes: 0 clean,
1 findings, 2 blocked because a precondition failed or an internal error occurred.

## Platform texts

Pull request, issue, comment and review texts never pass a Git hook. Agents write to GitHub only
through `scripts/checked-gh.ts`, run from the main worktree in a command line of its own. It has
its own small interface and never passes `gh` arguments through: each verb takes a few options,
every value and every body file is checked with gitleaks and this search list, and only then does
the command build the `gh` call itself.

```sh
node scripts/checked-gh.ts pr create --title "<title>" --body-file <file> [--base <b>] [--head <h>] [--draft]
node scripts/checked-gh.ts pr edit <number> [--title "<title>"] [--body-file <file>]
node scripts/checked-gh.ts pr comment <number> --body-file <file>
node scripts/checked-gh.ts pr review <number> --approve|--comment|--request-changes [--body-file <file>]
node scripts/checked-gh.ts pr ready <number>
node scripts/checked-gh.ts pr merge <number> --match-head-commit <sha> [--delete-branch]
node scripts/checked-gh.ts issue create --title "<title>" --body-file <file>
node scripts/checked-gh.ts issue comment <number> --body-file <file>
node scripts/checked-gh.ts pr update-branch <number>
node scripts/checked-gh.ts pr submit <number> --expected-head <sha>
```

Every call targets the repository of the checkout's `origin` by name; `GH_REPO` and `GH_HOST` are
refused. The command checks all raw text locally before sending any title, branch name or body to the
repository's Markdown render endpoint. This endpoint does not publish. Text nodes and the
href, src, alt and title attributes in its HTML pass through the search list and gitleaks.
A failed render or unexpected response blocks publication. There is no generic
API write: each write agents need is a verb of its own. `gh` gets a checked copy of each body file by a short
relative path and never gets a terminal to prompt on; its output is passed on line by line, and a
line that hits the search list is withheld. A merge is always a squash merge; each invocation reads the pull request state first. An already merged pull request succeeds without a second merge. For an open pull request the command checks the display name of the
merging account on the host of the target repository, which a squash merge writes as author name,
and refuses the merge on a hit without printing the name. `pr submit` marks a draft ready and puts exactly the expected head into the merge queue of `main` (GraphQL `enqueuePullRequest` with `expectedHeadOid`), after the same account check, and only when the admission `ci-gate` of that head is green: the one job of that name in the latest attempt of the newest `pull_request` run of `ci.yml` for the pull request's head commit, branch and repository. It waits up to five minutes for a running or not yet started admission run and refuses a red one with its link; a head already queued or a merged pull request changes nothing, and another head on the pull request or in the queue is refused. There is no `--admin`. Exit codes: that of `gh` when it ran,
1 for findings (nothing posted), 2 for a refused verb or option or a failed precondition.

Claude Code (`.claude/settings.json`) and Codex (`.codex/hooks.json`) run `scripts/gh-guard.ts`
before every shell command. It is an allow list: a command line that mentions `gh` runs only when
it is exactly one simple read call (`gh pr view|list|checks|diff`, `gh issue view|list`,
`gh run list|view`, `gh auth status`, or `gh api <endpoint>` with read options only), without
pipes, chains, redirections or substitutions. Everything else is refused with a message that names
the checked command. The guard prevents accidental direct writes; it is not a boundary against a
deliberate bypass with another tool. Codex runs project hooks only after the user has trusted them
once.

Which surface is checked where:

| Surface                                                                                  | Check                                  |
| ---------------------------------------------------------------------------------------- | -------------------------------------- |
| files, commit messages, branch and tag names, author addresses, tag messages and taggers | Git hooks                              |
| pull request, issue, comment and review texts; merging account's name                    | `scripts/checked-gh.ts`                |
| repository description, topics, organisation profile                                     | manual `check-text` run at each change |
