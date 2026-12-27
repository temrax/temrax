# The GitHub VCS adapter and the launcher of Temrax's own gate

Scope: REQ-VCS-002 in part (the GitHub VCS adapter of single-user mode), REQ-GATE-007 (every merge
entrance goes through the gate or is refused; the third recovery case of
[record 0016](../architecture/adr/0016-self-hosting-and-stages.md), decision 8), and REQ-GATE-012 in
part (team delivery through the platform's queue). For the gate in the merge queue run it reads
[the queue entry of a group commit](#the-queue-entry-of-a-group-commit): REQ-VCS-002 and
REQ-VERIFY-019 in part, the subject's check 5 of [the gate in the merge queue run](queue-gate.md).
For team mode see [team accounts](team-accounts.md) and the
[two-developer queue case](../delivery/github-team.md).

## Placement

`@temrax/vcs-github` is a new package beside `@temrax/vcs-local`: an adapter of row 3 of the
[dependency table](../architecture/README.md#building-blocks-and-permitted-dependencies) that depends
on `@temrax/core` only. It is not part of the CLI, because other users compose the adapter, and not
part of `@temrax/ci-github-actions`, which implements the CI contract. It joins the release set at
the workspace version and is first published with the new-names path.

For a personal account, `githubVcs` uses the `GhRunner` port in `@temrax/core`, shared with the Actions adapter.
The CLI passes `ghCommand` with the chosen executable. The executable authenticates itself
and GraphQL's `viewer.login` names the developer. The runner drops `GH_REPO` and `GH_HOST`
and disables prompts.

## GitHub App as a developer

`githubAppVcs` takes an app ID and an absolute private key path. It signs a short-lived
[app JWT](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
before any request. The authenticated [repository installation](https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app)
supplies the installation ID and `app_slug`. Its `app_id` must match and the installation
must be active. The installation's `account.login` names the owner of the installation.
Using that field as the actor would attribute the app's work to the owner.

The adapter requests an [installation token](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
for this repository alone. With that grant it reads [`viewer.login`](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
before reading a pull request and again for each account check. The shared account reader
requires the exact bot form for the installation's slug. The adapter returns the complete
login as received. A personal login, even one equal to the slug, fails this check.
The approver configuration stays unchanged. The same installation handles
the pull read and the head-bound enqueue. Requests go directly to `api.github.com` with
redirects disabled. The adapter keeps the token in memory and uses fixed diagnostics
because transport errors can contain request headers.

The CLI accepts `--vcs github --github-app-id <id> --github-app-key <absolute-file>`
on `review run`, `review status`, `gate --preliminary` and `gate accept`. Combining these options with
`--gh` is an error. A failed app lookup cannot select a personal session.
New team verdicts and role results use [version 3](bot-accounts.md). Reuse and reporting
require the acting account to match the stored attestation. The app cannot approve a plan
or accept a surface.

## The target branch

A delivery lands on the repository's default branch, whatever its name is: `main`, `master`,
`develop` or `release/2027`.

1. **Source.** The name is the one GitHub reports for the repository (`defaultBranchRef`). Temrax
   reads it itself. A pull request, the candidate, the configuration and an option of the command
   line never supply it.
2. **Bound once.** `temrax deliver` reads the name before it looks at the pull request. A pull
   request to another branch is `pull_refused` before anything runs. The gate gets the bound name.
   A gate that starts by itself binds the name its first read returns. The adapter keeps one name
   for its lifetime.
3. **Checked again.** Every later answer carries the name GitHub reports then. Another name than the
   bound one is `wrong_target`. The first read of the adapter does not compare the branch of the
   pull request yet. The last read before the write requires the bound name twice: as
   the default branch and as the branch the pull request targets. Anything else is
   `wrong_target`. The write names `refs/heads/<bound name>` and the base that was verified.
4. **Renamed or switched during a delivery.** A default branch that was renamed, or replaced by
   another branch, after the name was bound is `wrong_target`, and nothing is written. This holds
   even when both branches point at the same commit. A new delivery binds the new name. Test
   results stay valid for the same content.
5. **Between the last read and the write** GitHub offers no condition on the default branch. The
   write still names the bound branch and its verified base. If that branch was renamed, the update
   has no such ref and fails. If another branch became the default, only the verified commit reaches
   the bound branch. In both cases the read after the write reports the other name, the answer is
   `update_unconfirmed` and the write is not repeated. The same holds for a pull request that was
   moved to another branch in that moment.
6. **Names** are compared exactly, upper and lower case included. A slash is part of the name.
   Accepted are 1 to 255 ASCII letters, digits, `.`, `_`, `-` and `/`, without `/` at either end,
   `//` or `..`. Any other default branch name is refused before anything is written or run:
   `branch_unsupported` in `temrax init` and `temrax deliver`, `default_branch_unsupported` in
   `temrax doctor` and `invalid_record` in the adapter. Until the write is sent this reason comes
   first, also when another name was bound before. The first read takes only these names for the
   branch of the pull request too and answers `invalid_record` for another one. At the last read
   such a branch is `wrong_target` like every other branch. A name travels as a GraphQL variable. In a
   REST path it is percent-encoded, so `release/2027` is one path segment.

The merge queue is the one of the default branch: `mergeQueue` without a branch name, in the same
answer as the name. The local adapter keeps `main`.

## `read(id)`

One GraphQL query reads the pull request (node ID, number, state, draft flag, head commit, base
branch, the tip of the base branch, the parents of a merge commit, the ID of its merge queue entry),
the name of the [target branch](#the-target-branch) and whether that branch has a merge queue.

- `head` is the head commit.
- An open pull request uses the current base tip. A completed fast-forward uses `baseRefOid`.
  The first parent of the head can be another commit in the pull request. A queued merge uses
  the first parent of its merge commit.
- The state is `draft` (open, draft), `ready` (open, not queued), `queued` (open, with a queue entry)
  or `merged`. A closed pull request is `unknown_state`: the contract has no such state.
- **A queue entry is the entry of the pull request's head.** The entry is read by its ID only. Its
  `headCommit` is not the pull request's head but the merge group's commit, the commit that lands
  (checked live: a pull request queued at its head had an entry whose `headCommit` was the group
  commit of its merge-group run). The enqueue binds the entry to the head (`expectedHeadOid`), and
  a head that moves removes the pull request from the queue, so "queued at the head" means: an entry
  exists and the pull request's own head is that head. The group commit is exactly the landed commit
  a gate inside the queue run needs; `read` does not read it, the queue read below does.
- A missing pull request is `missing_pr`: no pull request in the answer, and every error, if any, of
  type `NOT_FOUND`. Any other GraphQL error, a missing or malformed field, an open pull request
  whose base branch is gone, a merged one without a merge commit, and a draft in the queue are
  `invalid_record`. A call that does not complete, or that fails without naming a missing pull
  request, throws.
- A number that is not a positive GraphQL integer is `invalid_input`, before any call.

## The merge commit

A branch entering the queue may be behind its target. A single-user fast-forward requires the
current tip in the branch. In both cases the gate judges a locally computed merge commit.

- `git merge-tree --write-tree` of base and head gives the merge tree. A conflict is a refusal before
  any judgement: the command exits 1 with `merge_refused` and `merge_conflict`.
- `git commit-tree` writes the merge commit with base and head as parents, a fixed message, a fixed
  invented identity and a fixed date, so the same base and head always give the same commit. It is
  never pushed.
- The decision's tree is that merge tree. The recheck runs on a clean worktree at that merge commit,
  which the command adds below its state folder and removes at the end.
- The merge depends on base and head alone: Git runs with fixed merge settings and no attributes
  file outside the two commits, and a records repository with merge settings of its own
  (`merge.*`) or an `info/attributes` file that is not empty is refused.

The local single-user path and emulated queue use the head. The
[serialized path](vcs-contracts.md#serialized-merge-without-a-queue) can publish a two-parent
commit. On GitHub the adapter cannot reserve target writes for the gate alone or update the
target and lock together. Without a queue the team command therefore blocks before judgement
(exit 1). GitHub App installations have no fast-forward operation.

### Single-user fast-forward

Only the single-user gate with `gh` can select `fastForward` for a branch without a queue.
For a head descending from the checked base, its tree must match the open gate decision.
On a disjoint, test-neutral advance, single-user delivery can supply a checked merge tree.
The adapter recomputes the merge locally and reads GitHub's `potentialMergeCommit`.
It requires exactly two parents in order (current base, PR head) and the same tree.
Only that server commit can advance the branch in this case. The plain gate still
requires the head to include the base. The ready PR must belong to the same repository and target its
[default branch](#the-target-branch). One fresh read holds the repository identity (`nameWithOwner`), branch name and tip,
the PR, the classic protection and every active rule. A missing or malformed `nameWithOwner`
refuses with `invalid_record`; a repository rename or transfer whose `nameWithOwner` disagrees with
the bound `owner/name` (ignoring case) refuses with `wrong_target` before returning `verified` or
writing, and fails confirmation with `update_unconfirmed` if detected after a write. Missing evidence stops the update.

The rules allow the update when all of this holds. Everything else is [handed over](#the-hand-over).

- Every rule has the type `CREATION`, `DELETION` or `NON_FAST_FORWARD`, which an update from the checked base
  that is never forced cannot break. A type outside this list, known or not, does not allow it.
- The list is complete: as many rules as `totalCount` says, 100 at most. `Ref.rules` holds the
  [active rules of the repository and of the organization](https://docs.github.com/en/graphql/reference/repos#ref).
- A classic protection asks for no approving review, status check, signed commit, linear history, resolved
  conversation or deployment, restricts no push and does not lock the branch. Its other options refine one
  of these. GitHub shows `requiresStrictStatusChecks` as true in a protection without any required check.
- The account can read that protection. An account without admin rights gets no `branchProtectionRule`,
  only a `refUpdateRule`, which does not show every option.

One [conditional ref update](https://docs.github.com/en/graphql/reference/git#updaterefs)
names that repository, the expected base and the exact commit selected above. A plain fast-forward could
still succeed after a competing push moved the base to an intermediate commit. The expected
base prevents that. Success requires one conditional write and a fresh read of the same repository,
the exact tip and the [merged PR](https://docs.github.com/en/pull-requests/reference/pull-request-merges#indirect-merges).
GitHub can show the new tip before closing the PR, or drop the write response (such as an HTTP 502)
after committing the update. After an accepted update or a lost or failed write response, if the
same PR is still open without a merge commit and all other checks match, or if a read gets no answer,
the adapter reads both again up to five times. It waits half a second, one, 1.5, three and then four
seconds.
A clear refusal from GitHub, a mismatch, or lack of confirmation gives `update_unconfirmed` and exit 2.
Inspect the branch and PR before proceeding. The command never repeats the write.

### What the repository takes

The settings of a repository say in which form a pull request may land: a merge commit, a squash or a
rebase. GitHub does not apply them to an update of a branch, and Temrax does. It lands the commits of a pull request as they
are, so it lands them only where a merge that the settings allow would bring them as they are:

| The settings allow        | Temrax lands                            |
| ------------------------- | --------------------------------------- |
| merge commits             | every change                            |
| rebases, no merge commits | a change without a merge commit         |
| squashes alone            | a change of one commit that is no merge |

Behind a base that moved it is GitHub's merge commit that would land, so merge commits have to be allowed. Every
other change is [handed over](#the-hand-over), although no rule asks for it.

### The hand-over

An administrator's update passes over some rules without a word. So a rule that Temrax does not count as
harmless is GitHub's to apply, whoever runs the gate. `fastForward` answers `verified` then, with the name of the
branch, the merge methods that are allowed and what the branch asks, and sends nothing. The gate says it in words, with the
names of the required checks, because `gh pr merge` often gives the same sentence for different policy reasons. All other checks come first, so a
stale base, another head or another tree is refused as before a landing.

- The methods are those that the repository allows, in the order squash, merge commit, rebase, less those
  that a `PULL_REQUEST` rule does not name, the merge commit under a linear history and the rebase where
  signed commits are asked, because GitHub
  [does not sign the commits of a rebase](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification#signature-verification-for-rebase-and-merge). Rules that this account
  cannot see can forbid one more. GitHub refuses it then.
- The gate prints the first one as `gh pr merge` with `--match-head-commit`, never with an option that passes over a
  rule or merges later. GitHub takes no expected base: a base that moves before the merge is the
  caller's to notice, and the answer names it.
- The decision record is the one of a landing. What landed is read later by `temrax observe`.

**Known limit.** Entries ahead in the queue change what lands: the queue builds a group commit on
them after the enqueue. The queue's own required check verifies that commit. Binding the decision to
it needs the gate inside the queue run, on the group commit: [the gate in the merge queue
run](queue-gate.md).

## `merge(request)`

In the order of the contract:

1. A bad number or object ID is `invalid_input`. The pull request is read as above.
2. The binding: a head other than the head now is `head_mismatch`. For a merged pull request, a base
   other than the commit it landed on is `base_mismatch`. The merge tree of the request's base and
   head is computed again; a conflict or another tree than the request's is `tree_mismatch`.
3. The state: `merged` answers `merged` again and `queued` answers `enqueued` again (the binding
   already matched the pull request's head) only when the base branch is the bound
   [target branch](#the-target-branch); when `merged` or `queued` has another base branch, it is
   `wrong_target`. Any state other than `ready` is `wrong_state`.
4. The target: a base branch other than the bound [target branch](#the-target-branch) is
   `wrong_target`. For an open pull
   request the bound base is the tip of the target, so a target that moved is `stale_base`. A target
   without a merge queue is `queue_required` for this operation. An enqueue never falls back to
   a fast-forward.
5. `enqueuePullRequest` with `expectedHeadOid` set to the head, so the platform refuses any other
   head. An answer that names a queue entry (its ID) is `enqueued`, with the state `queued`. Any
   other answer (an error, or no entry) is read again, and a refused read refuses with its reason.
   Then, in this order: an open pull request in the queue whose head is the request's head is
   `wrong_target` if its base branch is not the bound [target branch](#the-target-branch), and
   `enqueued` otherwise (a merged one is not); a head other than the request's is `head_mismatch`;
   a merged pull request whose base branch is not the bound [target branch](#the-target-branch) is
   `wrong_target`; an open pull request whose target tip is not the request's base is `stale_base`;
   anything else is `wrong_state`.

A refusal at any step sends no enqueue. Every refusal of the read in step 1 refuses `merge` with its
reason.

`openDraft` and `ready` are `unsupported`: in single-user mode pull requests are opened and marked
ready through the repository's own write path. The core gains the refusal reasons `wrong_target`,
`queue_required` and `unsupported`; the merge step of `temrax gate` maps them to exit 2.

## `report(id, report)`

Reports stay local in both modes. Team reviews first pass the
[account check](vcs-contracts.md#choosing-ci-on-the-host). The adapter checks the report's form
(`invalid_input`), reads the pull request (`missing_pr`) and compares the report's head with the head
now (`head_mismatch`). It then stores the report through a report store port. The CLI fills the port
with `vcs-local`'s store in the local records repository: one blob `<record digest>.md` per record in
a tree at `refs/temrax/reports/<id>`, added by compare-and-set; a record reported before keeps its
first text. Nothing is written to GitHub: no comment and no check run. A refused report would end
every gate run in `report_failed`; a comment would be a write of text by the product that the
repository's checked write path never sees.

## The queue entry of a group commit

The gate inside the merge queue run knows the group commit Q it checks and Q's expected parent B
(from the run's event). It needs to know that Q is the current queue entry of exactly one pull
request, and at which head H ([the gate in the merge queue run](queue-gate.md), "The subject",
check 5). `githubQueue({ repository, host?, target?, runner })` gives
`groupEntry({ group, base, expected? })` for it, beside `githubVcs` and through the same runner port
and name checks. The core `Vcs` contract does not change. `expected` is the entry ID and the head
that a first read returned; the gate passes it at its second read, right before it writes its
result.

One fixed query reads the name and tip of the default branch and every entry of its merge queue,
each with its ID, position, state, base commit, group commit (`headCommit`) with up to two of its parents, and its
pull request's number, head and state. It is read exactly, as `read` is: every object holds exactly
its fields, object IDs are 40 lower-case hexadecimal characters, numbers are positive integers, entry
IDs are unique, an entry state is one of `QUEUED`, `AWAITING_CHECKS`, `MERGEABLE`, `UNMERGEABLE` and
`LOCKED`, and a pull request state one of `OPEN`, `CLOSED` and `MERGED`. An entry that waits for its
group has no group commit and no base commit yet; no other field may be absent, the target branch
included. An answer that does not show the whole queue in one page (`hasNextPage`) is refused like
any other deviation. The optional `target` is an expected name of the default branch. Another
reported name is then `wrong_target`.

The result is `current` with the entry (ID, position, state, pull request number, head H, B and Q);
`stale` with a reason, for a group the platform drops, so that the gate reports nothing for it; or
`refused` with a reason, when the subject itself is wrong. How the run records each is the gate's
part. The first row that matches decides, where an entry "names Q" when its group commit is Q:

| Row | Condition                                                                       | Result                                                    |
| --- | ------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1   | Q, B or `expected` is malformed                                                 | `invalid_input`, before any call                          |
| 2   | the call does not complete or fails; the answer is not exact; no merge queue    | `PlatformUnavailable`; `invalid_record`; `queue_required` |
| 3   | two or more entries name Q                                                      | refused `group_not_single`                                |
| 4   | no entry names Q, and the tip of the target is Q                                | stale `landed`                                            |
| 5   | no entry names Q                                                                | stale `entry_missing`                                     |
| 6   | Q has not exactly one parent                                                    | refused `parents_not_single`                              |
| 7   | Q's parent is not B, or the entry's base commit is not B                        | refused `base_mismatch`                                   |
| 8   | the tip of the target is not B                                                  | stale `base_moved`                                        |
| 9   | the entry is not `AWAITING_CHECKS` or `MERGEABLE`, or its pull request not open | stale `entry_not_current`                                 |
| 10  | `expected` names another entry ID                                               | stale `entry_replaced`                                    |
| 11  | `expected` names another head than the pull request's                           | stale `head_moved`                                        |
| 12  | otherwise                                                                       | `current`                                                 |

- **Stale, replaced, reformed.** A pull request taken out of the queue, or put into it again, leaves
  no entry naming the old Q: a new entry gets a new group commit. When a leading group fails, the
  queue forms a new group for the pull request behind it, so a still running run of the failed group
  finds nothing (row 5), and the new group is judged on its own subject. Facts 6, 7 and 9 of the
  queue note are the platform's side.
- **One pull request per group** (REQ-VERIFY-019). This repository's queue builds one group at a
  time, so only the first entry has a group commit. Under a wider setting, a group built on another
  group has that group as its parent, not the tip (row 7 or 8), and a group commit two entries name
  is row 3. The gate's check 6 (Q's tree equals `git merge-tree --write-tree B H`, with the exported
  `mergeTree`) also refuses a tree that holds a second pull request.
- **A head pushed after the enqueue.** The platform removes the entry (row 5). In the moment before
  the removal the entry still names Q with the new head: a first read returns that head, and the
  gate's check 6 refuses it unless the merge tree is the same; a push between the two reads is
  row 11.

## `temrax gate` and `temrax gate accept`

`--vcs local|github` chooses the adapter, `local` by default. With `github`:

- `--repository` is the local records repository (any Git repository; its common Git directory
  holds the records and the journal). `--repository-name` names the platform repository.
  Personal access takes the fully qualified path `--gh <file>`. The preliminary and acceptance
  commands also support the [app options](#github-app-as-a-developer).
- `gate` takes no `--checkout`: it makes the worktree of the merge commit itself, after the base
  configuration was read from the repository and passed its checks;
- `gate accept` reads the head through the adapter and is otherwise unchanged.

The merge step stays the only call of `Vcs.merge`.

## The merge entrances of Temrax's own repository

- `checked-gh pr merge` is always refused: it is a direct merge.
- `checked-gh pr submit` reads, in the same GraphQL query as the pull request, the tip of its base
  branch and `temrax.config.json` there. While the stage plan of that configuration has no `gate`
  record in `observing` or `required`, the submit is today's path. With one, it is refused and names
  the launcher. The switch of daily use is therefore a configuration change.

Team projects always use the launcher, including those with only a required
`queue-gate` record. Both actors follow the [same procedure](../delivery/github-team.md).
The app path uses the installation adapter for signing, repository selection, viewer
checks and GraphQL. Its HTTP transport retains the same installation headers in memory
for draft creation and admission reads. Only the checked
body goes to the draft endpoint. The ready mutation uses the pull request node read
from the origin repository. Before submission the checked client reads the viewer
again and checks the full bot login against the search list. Both paths bind the
enqueue to the expected head.

## The launcher of the own gate

```text
node scripts/pinned-gate.ts --pull-request <n> --expected-head <commit> --repository <records>
     --contract <file> --tool <pinned clone> [--git <file>]
     [--gh <file> | --github-app-id <id> --github-app-key <absolute-file>]
```

It runs from the main checkout and builds the gate's argument list itself.
Only the preliminary gate accepts the app pair. An app submission therefore requires
a required queue gate and a judging pin with the installation adapter. The launcher
reports the preliminary exit and whether the bound answer permits publication.
Confirmation, record publication through Git and observation receive no app options.

1. The base is the tip of the pull request's base branch as the platform names it (none:
   `base_unknown`), and must be a commit of the records repository (`base_missing`). The launcher,
   `pinned-review.ts` and `checked-gh.ts` must equal their copies at the base
   (`launcher_not_from_base`).
2. **The pin must be known.** The pin checks of `pinned-review.ts`, now one exported function both
   use: the pin record's form at the base, the tool checkout present, clean and at the pinned commit,
   the tag naming that commit here and at `origin`, the keeper runtime on Windows. Any failure exits
   3 with `pin_unknown` and the check's code, before any write and before any gate: nothing is judged
   and nothing is enqueued. The way back is the rule change that names the preceding pin. While the
   base names the unknown pin the launcher refuses that change too, so it lands through the
   repository's own merge path on the owner's word, recorded with it. A tool checkout inside the
   records repository, or the records repository inside it, exits 3 with `tool_inside_repository`.
3. The [team preset](operating-presets.md) must resolve with its required server gate.
   For single-user mode the configuration at the base must be readable (`config_unreadable`).
   The stage plan's
   last `gate` record must be `observing`, and `mergeGovernance.gate.effectLevel` must be `observing`
   explicitly. The stage record is checked first: a last `gate` record in `required` exits 3 with
   `gate_required_unsupported` (a required gate needs the queue-run binding of team mode), and no
   record or another stage exits 3 with `gate_not_in_use`. Only then the effect level: with an
   `observing` record, an effect level other than `observing`, `required` included, or none exits 3
   with `gate_not_observing`. Then **the path**: the last `queue-gate` record of the base's stage
   plan, for a head of the recovery class too, read as the gate and the wrapper read it. Absent or
   `observing` is the path of steps 5 and 6; another stage than `required`, or a stage plan that is
   no list of objects, exits 3 with `queue_gate_stage_refused`. Under `required` the judging pin's
   commit must hold `packages/gate/src/preliminary.ts` as a regular file, or the launcher exits 3
   with `pin_unsupported` ([queue gate](queue-gate.md), "The launcher under `required`"). Last, the
   launcher creates its temporary folder for the run (step 8); if it cannot, it exits 3 with
   `temporary_unavailable` under `required`, and otherwise goes on with the session's temporary
   folder, as before, and `temporary: session` in its line.
4. Today's submit, in shared code, reading the pull request again, in this order: a merged pull
   request ends with nothing changed; one that is not open is refused; a base branch other than
   `main` is refused; a tip of the base branch other than the base of step 1 is refused; a head other
   than the expected head is refused; a pull request in the queue (an entry, whose pull request is
   at the expected head as just checked) ends with nothing changed, and one not in the queue goes on;
   a merging account whose name hits the search list is refused; a draft is marked ready (a failed
   call ends there with its exit); the admission `ci-gate` of the expected head must be green within
   the wait, or the submit is refused.
5. The pinned `temrax gate --vcs github` runs. Its output line and exit are recorded; an observing
   gate never blocks, so the enqueue follows whatever it answered, a gate that could not start
   included. **Under `required`** the plain gate never runs: the pinned `temrax gate --preliminary`
   runs without a local verification digest. Only its answer bound to this pull
   request, base and head with exit 0 and `evidence_pending` goes on. Then the confirmation query
   runs as on the other path; its answer is recorded and stops nothing. Each stop ends with `launcher: stopped`, a
   `stop` naming the step, exit 2, nothing published after it and nothing enqueued.
6. **The records are published** ([published records](published-records.md)). A pin whose commit
   holds no `packages/cli/src/gate-records.ts` publishes nothing (`pin_unsupported`). Otherwise:
   - the records repository's hooks path, as Git names it (only its line end removed), must be its
     own `.githooks` with a `pre-push` entry that is a file the launcher may execute, so Git runs
     it (`hooks_inactive`);
   - the pinned `temrax gate records` runs with an argument list the launcher builds (repository,
     its name, the pull request, the base of step 1, the expected head, the contract, Git); the last
     line of its output (the text after the last line end, one final line end not counted) is read
     exactly: exit 0, `checked`, and exactly the five record refs of the pre-push hook's list in
     order, or the four besides `refs/temrax/approvals` in the same order (the answer of a pinned
     command from before that ref), each with an object ID or `null`, and no other field in a tip. A refusal of the command
     is `records_refused` with its code, in exactly two forms: exit 1 with `subcommand: records`,
     `outcome: refused` and a `reason` whose `code` is an identifier; or exit 3 with the command
     line's refusal line (`command: gate`, no `subcommand`, a `refusal` code). Anything else, a
     refusal without a readable code or with another exit included, is `answer_unreadable`;
   - every answered tip must be a commit itself, never a tag that would peel to one
     (`tip_not_commit`);
   - `origin`'s tips of the published refs are listed by exact name; a remote tip the local tip did not
     grow from, or a remote store beside an empty local one, is `remote_diverged`;
   - the tips `origin` does not hold yet are pushed by commit, all or none
     (`git push --atomic --no-follow-tags`, each as `<commit>^{commit}:<ref>`, a source no local ref
     name can stand in for), never forced, through the pre-push hook; a refused push
     is `push_refused`, and the remote is read back (`readback_mismatch`);
   - the local tips are read again: a store that moved meanwhile, such as a review written between
     the check and the enqueue, is checked and published once more, and if it moved again it is
     `records_moved`;
   - the records command runs at most three times in all: again after its refusal `stores_moved`
     (a concurrent submit moved the stores while it read them), and once again after the local tips
     moved, as above. When no run is left, the last refusal stands. Other refusals are not retried.

   The push and the remote listings run with the user's own Git configuration, which holds the
   credentials of `origin`. Under `observing` the outcome is recorded and never stops the enqueue;
   under `required` every refusal, and a pin without the records command, stops (`stop` of step
   `records`).

7. The expected head is enqueued with `expectedHeadOid`; an answer that names a queue entry (its ID)
   confirms it, and any other answer exits 2 without reporting an enqueue (the call was sent: read
   the queue before any retry). The output is one JSON line: pin, base, the gate's line and exit,
   the records' outcome, and the submit's exit. Under `required` the line names `queueGate`, the
   preliminary answer in place of the gate's, the records command's runs (`attempts`), and the
   `stop` when it stopped; under `observing` it is unchanged.
8. **The temporary folder.** Every pinned child (gate, preliminary judgement, confirmation query,
   records command) runs with `TEMP`, `TMP` and `TMPDIR` set to a folder the launcher creates
   fresh for the run below `.temrax/state/launcher` in the user's home folder with a plain `mkdir`,
   inheriting the access list of the CLI's private state folder, which it never creates itself
   (without it: step 3), and removes afterwards, whatever the run answered; one it cannot remove is named on standard error. A verdict's validity then never
   depends on the calling session's temporary folder.

Exit codes: 3 for a refusal of steps 1 to 3, with nothing written and no gate run; 2 for a stop
under `required`; otherwise the submit's: 0 enqueued, or nothing to change (merged, or queued at the expected head; no gate runs);
1 the merging account's name hits the search list; 2 any other refusal of step 4, nothing enqueued
and no gate run; the exit of the failed call when marking ready or enqueuing fails.

## The settings check of `temrax doctor`

For a single user, `doctor --vcs github` checks the sign-in with a silent account request.
Without a required queue gate, a read-only query checks write access and the landing path.
It reads the rules and merge settings of the default branch as the gate does: the path is `fast-forward`
where the rules allow an update and the settings allow merge commits or rebases, and `hand-over` elsewhere
(including repositories where squashes alone are allowed), and both pass. The gate still checks the actual PR, tree and base at delivery. If the branch has a queue, its rules apply.
The absence of a bound server workflow is an error for a team or a required queue gate.

`readQueueSettings` checks the queue and its workflow (REQ-VCS-005 and REQ-TEAM-003).
It reads three things through `gh api` with GET requests.

- the repository (`/repos/<owner>/<name>`), for its ID and the name of its default branch, which is
  the target branch unless the caller names another;
- the active rules of the target branch (`/repos/<owner>/<name>/rules/branches/<target>`), the
  organization's included, each with the ruleset it comes from;
- each of those rulesets in the repository's view (`/repos/<owner>/<name>/rulesets/<id>`), for its
  bypass actors and whether the reader may bypass it.

The organization's own ruleset API (`/orgs/<org>/rulesets`) needs the `admin:org` scope of a
classic token and answers 404 without it; the repository's view needs no organization scope and
shows the organization's rulesets that apply, with their bypass actors to a reader who may see
them.

The errors: no merge queue rule; a missing `pull_request`, `non_fast_forward` or `deletion`
rule, each a direct path; a bypass actor, or a reader who may bypass; bypass actors the reader
cannot see; a `workflows` rule that exempts the creation of the target branch
(`do_not_enforce_on_create`, `required_workflow_exempt`); a required workflow of another
repository, of another ref than the target branch, or with a malformed commit; no bound required
workflow at the gate's path (`.github/workflows/queue-gate.yml` unless the caller names another;
another required workflow does not stand in for it); and a required status check that names no
app, which any job or status that posts its name satisfies. A required status check bound to an
app, such as `ci-gate` to GitHub Actions, is no error: every such check comes from the
candidate's own workflows and protects nothing, so the protection comes from the required
workflow, which runs `main`'s file. The check lists each required status check bound to GitHub
Actions as a note, `candidate_satisfiable`, so that nobody counts such a check as protection. A
rule of a type the check judges must have the shape the API gives it (parameters for a merge
queue, pull request, status check or workflows rule; none for a non-fast-forward or deletion rule),
or the answer is unreadable; a rule of another type only adds a restriction and is passed over. An
answer the check cannot read, a full page of rules or a ruleset that does not match its ID is
`settings_unreadable`, and then nothing else is judged.

### The rules of a team

`readTeamRules` compares the same answers with `teamCheck` of the base. For a private repository it
also reads who may use its workflows (`/repos/<owner>/<name>/actions/permissions/access`), because
GitHub takes the workflow rule for a private repository only when that shares its workflows with
the organization. It expects:

- a `workflows` rule for `.github/workflows/temrax.yml` of this repository at `refs/heads/main`. A
  fixed commit does not count, because a change of the file on `main` would never take effect;
- with `workflow-pr`, the required check `temrax` from GitHub Actions in a rule that asks for an
  up-to-date branch (if missing, `check_missing` reports: "Error: a workflow is required, but the
  check temrax is not, so GitHub does not require an up-to-date branch. A pull request behind main
  can land on a state that was never tested.");
- with `workflow-queue`, a merge queue. Under either value a queue has the grouping strategy
  `ALLGREEN`, because otherwise it lands an entry that failed when a later one of its group passes;
- a `pull_request` rule with approval by a code owner, `non_fast_forward` and `deletion`;
- no exception in the rulesets that hold these rules (including `merge_queue` rulesets under both
  `workflow-pr` and `workflow-queue`).

Required files of other repositories say nothing about this one and are passed over.

The first of these gives the state: rules that cannot be read (`unreadable`); neither the workflow
rule nor the second rule (`prepared`); one of the two without the other (`incomplete`, for the
second only while `main` has no queue, since with one no pull request lands behind `main`); access
that cannot be read (`unreadable`); any other finding (`mismatch`); somebody excepted
(`exception`); exceptions that cannot be read (`unreadable`). The findings always name everything
that applies. Only without a finding does `doctor` say that changes are tested. A setting of a
shape that is not known is unreadable, never absent.

## Trust boundaries

External, read exactly: GitHub's answers (GraphQL and REST text), the arguments, files (the pin
record and configuration at the base, the contract), Git (the base's blobs, the tool checkout, the
tags at `origin`, the records repository, its hooks path, the record tips at `origin`) and the exits
of `gh`, Git, the gate and the records command, and the records command's output line. Internal,
trusted and out of scope: values between Temrax modules, such as the gate's answer and the
adapter's.

For the queue read: external, read exactly, are the exit of `gh` and the GraphQL text; Git is the
gate's check 6. Internal, trusted and out of scope, are Q, B and `expected` (their form is checked)
and the gate's use of the result.

## GitHub Enterprise for one user

Single-user support covers `*.ghe.com` and GitHub Enterprise Server 3.21 or newer (built against
recorded answers, not yet proven on a real server). Set `temrax init --github-host <hostname>`
(an exact lowercase DNS hostname; malformed values refuse with `invalid_option` before checking
`origin`, and `github_host_mismatch` names the expected host) and commit `githubHost` in
configuration version 10 on the default branch.

Temrax reads `githubHost` from the default branch through `origin/HEAD` before contacting GitHub
(or `origin/main` / local `main` when `origin/HEAD` is absent) and rechecks the default-branch tip's
`githubHost` before acting. After a default-branch rename, fetch the new branch and run
`git remote set-head origin --auto`. The candidate, working copy, and `GH_HOST` cannot choose the
host; `parseGithubOrigin` refuses local paths, `file://`, and `http://` URLs before any API call
(never echoing raw URLs in diagnostics), and a single HTTPS, SSH, or scp-style `origin` must match
the confirmed host exactly. Every REST and GraphQL request (including QA order reads for image
demands) and pull-request link uses that host, and post-delivery background collection preserves
`GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN` alongside `GH_TOKEN` and `GITHUB_TOKEN` (while
dropping `GH_HOST` and `GH_REPO`). `temrax doctor` reconciles `--config-dir` and checkout host pins
(`github_host_mismatch` on disagreement) and refuses Enterprise team mode or a required queue gate.
Both local queue mirrors and fetched `https://` queue runs check the actual base's `githubHost` and
refuse Enterprise hosts with `enterprise_unsupported`, and when a repository's GitHub Actions app ID
is unknown on an Enterprise host, checks fail closed rather than assuming the `github.com` app ID.

The GitHub App, team mode, `teamCheck` (`init --team`, `team checkout`, and `doctor` all enforce
`team_check_host` across layers when an Enterprise host is present), and the server check in the
queue stay restricted to `github.com`.

## Evidence

Each case with its twin:

- `read` in each state, and a malformed or foreign answer;
- the enqueue bound to the head, and a moved head refused;
- refusal of a missing queue on the queue path and the bound enqueue with one,
- a checked single-user fast-forward, a competing update and an unconfirmed write,
- each kept check: target, merging account, admission, expected head;
- `pr merge` refused; `pr submit` with and without a gate stage at the base;
- the launcher with an observing gate that would block and with a gate that fails: the enqueue
  follows both;
- the pin unknown (no gate run, no write) and the pin known (gate, then enqueue);
- the report stored, repeated, and refused for a moved head;
- the merge commit: a conflict refused before judging, and a moved `main` judged at the merge tree;
- the queue entry of a group commit: found and current; a head pushed after the enqueue; an entry
  removed; a queue reformed after its leader failed; two pull requests in one group; a group commit
  with two parents; and each other row of its table. Every recorded answer is checked against the
  query's own selection.

An oracle written by a separate author from this note decides the order of `merge` and the
launcher's table independently, and one written from the queue read's table alone decides
`groupEntry` over the combinations of entries, parents, base commits, tips, states and `expected`.
