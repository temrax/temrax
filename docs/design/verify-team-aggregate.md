# Team aggregate verification

[REQ-VERIFY-014 and REQ-VERIFY-015](../requirements/verify.md) give the team one
repository-wide run over all merges since the last green marker.
[ADR-0011](../architecture/adr/0011-operating-modes-and-gate.md) assigns this work
to the server and reserves authorization for a repository approver.

## Local boundary

`verify aggregate --assign-candidate` reads the configuration from the exact Git base.
A team base returns `blocked` at `aggregate` with `team_aggregate_server_only` before
local setup, adapter planning, listing or marker access. The window checks the planned
base too. A direct `startAggregate` returns `unassigned` before reading the marker
if it has no assignment. Otherwise it checks the assignment's start in Git, which
must match the marker when one exists. A candidate that selects single-user mode cannot
override either check. The [single-user window](verify-aggregate.md) still starts on
an exact owner assignment, even below the recommendation threshold.

## Standing assignment

The `verify aggregate-ci` command takes its authority from the protected CI
job. The server resolves the repository and current protected target tip from the
platform. This tip is the policy base and the end of the window. The verification
plan's diff base remains the previous green commit. A stale event, a developer's
checkout, a CI environment flag or a supplied assignment file cannot authorize a run.

Read the regular blob `.github/temrax/aggregate-assignment.json` at the policy base.
Protect creation, replacement and deletion with an approver-only publication job.
It obtains the [acting account](team-accounts.md) from the platform, checks the
protected base's `mergeGovernance.approvers` and binds the account to the exact
published bytes. The server checks that provenance and current membership again
(case insensitive). A typed name, a commit author or ordinary permission to merge
a pull request is insufficient. Without enforced writer restrictions or evidence
of the publishing account, refuse the job.

The closed `aggregate-assignment` v1 record holds `schemaVersion`, `kind`, `repository`
(platform repository name), `target` (full protected branch ref), `approver.account`,
`initialBase` (full commit ID), `scope`, `validFrom` and `validUntil`. Use server UTC
time in the half-open interval from `validFrom` through the instant before `validUntil`.
Only the active blob counts. Removal revokes it, and renewal or widening requires a
fresh publication. Check the tip, digest, authority and time again at acquisition.

This choice costs one schema and protected publication with account provenance.
A field in `temrax.config.json` would share the configuration loader but require a
new configuration version, migration of readers and examples, and the same protection
against a developer widening the grant. The separate record keeps that lifecycle
independent of the project configuration.

## GitHub evidence

The trusted Linux job calls `verify aggregate-ci --repository <checkout> --contract <file>
--approval <digest>` with the full history and approval store available. The installed
CLI uses `/usr/bin/gh`. Its aggregate VCS adapter treats the Actions environment as a
lookup key. It reads the run by ID and the jobs for its exact attempt. It requires
a push to the same repository from the target branch, workflow
`.github/workflows/aggregate.yml`, and one in-progress `aggregate` job matching the
runner and head SHA of the active run. The branch API must show that SHA at the
protected tip. The checkout's HEAD must agree.

For the active blob, find the most recent first-parent change of its path. Read the
blob at that commit and require the same object as at the tip. Use the commit's
first parent to look up successful `workflow_dispatch` runs of
`.github/workflows/publish-aggregate.yml` at that exact SHA on the same branch.
Require both repository fields to match, attempt one, and identical `actor.login`
and `triggering_actor.login`. Read that attempt's jobs through the Actions API.
A completed, successful job at the parent must have the exact name
`published <full-commit-id> <sha256>`. These are the publication commit and the
lowercase SHA-256 of the raw assignment bytes, including any final newline.
The protected workflow must derive the name from its own publication outputs.
It must never take these values from dispatch inputs. This binds the actor to
both the bytes and their publication, even after removal and restoration.
Missing proof for an existing assignment returns `assignment_invalid`.

## Admission before execution

1. Require team mode and a protected server context. Read the shared marker. Use
   `lastGreen`, or the assignment's `initialBase` before the first green run.
   Keep that initial start across retries. Require it on the target's first-parent
   line and count every subsequent first-parent commit through the pinned tip.
   Start only when the count reaches the base's `evidence.collection.recommendAfter`
   and the standing assignment and scope checks pass together.
2. With the installed [stack adapter](../architecture/adr/0004-stack-and-runner-adapters.md),
   plan the full tree without graph narrowing. Include fixed steps and all groups.
   Keep the real window diff for admission. Check the union of paths changed by
   each merge against its first parent, including deletions and reverted changes.
   In both that union and the plan's window diff, exempt only the active assignment's
   exact path, `.github/temrax/aggregate-assignment.json`. The publisher proof covers
   its publication and renewal. Check every other path in the same commit.
   Check each step's members, input scopes, outputs and working directory without
   that exemption. A file matches exactly and a trailing slash covers descendants.
   A working directory must be an approved directory or lie inside one. The root
   (`.`) and repository-wide inputs require `repository`. Unknown breadth blocks.
3. For example, an assignment for `src/` and `test/` covers a change in `src/a.ts`
   and a test reading only those directories with no other outputs. Adding a read
   of `src-extra/a.ts` blocks the entire run before any listing or step. Never
   trim a plan to fit. Bind the checked plan to the window, contract and server
   profile. The standing assignment leaves plan approval and growth checks intact.

## Serialization and completion

Use the shared, protected marker ref itself as the lock, following the
[conditional update pattern](vcs-contracts.md#serialized-merge-without-a-queue).
The protected job is its sole writer. Pin one ref per repository across jobs and
targets, and reject a conflicting `git.markerRef`. A local clone's ref cannot serialize
independent runners. A workflow concurrency group can queue a contender silently.

The GitHub adapter maps the default `refs/temrax/marker` to the shared branch
`refs/heads/temrax-aggregate-marker`. It reads the applicable branch rules and
requires the active `temrax-aggregate-writer` ruleset to restrict creation,
updates, deletion and non-fast-forward changes. Its only bypass must be a
single dedicated GitHub App with mode `always`. The protected job needs visibility
of the bypass list and must isolate that App's authority from steps and listings.
On first use, create the ref at a parentless commit with a single `marker` file.
Otherwise read the file at the observed ref SHA. Each subsequent write uses
`createCommitOnBranch` with that SHA as `expectedHeadOid`. Only a confirmed
write supplies the next comparison token.

A team `marker` v2 keeps the revision, last green commit, update time and running
slot of v1. It binds the repository and window start even on failure. A running
slot names the unique run, CI job and attempt, candidate, start time, assignment
digest and plan digest. Single-user markers stay at v1. Compare-and-set the exact
observed remote tip (absence on first use) to the running revision before listing
or dispatch. Only the winner executes. Keep ref write authority outside executed
code. A loser returns immediately. Only the holder can replace that exact revision
with the idle marker. Advance only on [checked green evidence](verify-aggregate.md)
for this run, window and full breadth. On confirmed failure retain the start.
After an uncertain end, recovery requires the operator to confirm that the named
job stopped and conditionally release its exact revision. Age grants no takeover.

| Condition                                                                                                   | Refusal                                          |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Missing protected job, wrong mode or stale target                                                           | `aggregate_context_invalid`                      |
| No active assignment                                                                                        | `unassigned`                                     |
| Malformed or unknown version, wrong repository or target, unproved account, lost membership or invalid time | `assignment_invalid`                             |
| Invalid start or insufficient merges                                                                        | `since_not_ancestor` or `aggregate_not_due`      |
| Incomplete plan or scope exceeded                                                                           | `breadth_unknown` or `assignment_scope_exceeded` |
| Unavailable or inconsistent protected marker store                                                          | `marker_store_broken`                            |
| Running holder or failed comparison                                                                         | `aggregate_running` or `marker_moved`            |

The protected execution and publication workflows are a separate delivery.
