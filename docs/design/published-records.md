# Design note: the published records

The [queue gate](queue-gate.md) judges evidence from published stores. It validates
them locally before publication and again after fetching them for the run. Its own
decision stays local. A snapshot of record tips detects a rewind between groups.

## The allow-list

Exactly these refs are published, each as a whole store: one commit chain whose tree holds one blob
per record, named by the SHA-256 of its canonical bytes ([governance records](governance-records.md),
"Where the records live").

| Ref                                                             | Holds                                                                                                  | Read by                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------- |
| `refs/temrax/verdicts`                                          | `verdict` version 1                                                                                    | `parseGovernanceRecord`     |
| `refs/temrax/results`                                           | `role-result` version 1                                                                                | `parseGovernanceRecord`     |
| `refs/temrax/choices`                                           | `contract-choice` version 1 (below)                                                                    | `parseGovernanceRecord`     |
| the base's `evidence.git.contractRef` (`refs/temrax/contracts`) | `contract-head` version 2, every revision of every package                                             | the contract store's reader |
| `refs/temrax/approvals` (`evidence.git.approvalRef`'s default)  | `plan-approval` versions 1 and 2, with the `contract-head`, `base-plan` and `plan-scaffold` each names | the approval store's reader |

Every record is published whole, with its `schemaVersion` and `kind`. Its exact reader is the field
allow-list: a record holds every field its schema lists and no other, so the server can check
binding, round, family and model from the record itself, never from a digest alone (REQ-GATE-003).
The list needs configuration version 5, which names the contract store; a configured ref that
collides with a governance ref refuses (`ref_collision`), as it does for every writer.

The [shared results](../delivery/configuration-contract.md#share-the-results-of-landed-changes) of a
single-user project in `refs/temrax/shared` are not on this list. They are in the same form, and
no gate reads them.

**Never published:** the acceptances, the gate
decisions (they stay local, [gate](gate.md), "No older approval over a newer block"), the review reports below
`refs/temrax/reports/` (they hold finding text), the evidence and marker stores, the journals and
the observation namespace.

**The commit form.** Every commit of a published chain has a tree, at most one parent (so the
history is one chain), the stores' fixed identity `Temrax verify <verify@temrax.invalid>` as author
and committer, and exactly the store's message and its line end: `temrax verdict`,
`temrax role-result`, `temrax contract-choice`, `temrax contract revision` or
`temrax plan approval`. No other header (a
signature, an encoding) and no other text. Each tree entry is a blob named by a digest. So a
published chain holds its records and nothing else; what a fetch reaches besides the records is the
write time of each commit, which is disclosed.

## The projection check

`checkPublishedRecords(git, config, repository)` of `@temrax/gate` reads every published store of a
repository under the base's configuration and answers each published ref with its tip (`null` for an
empty store) and the number of records it holds, or the first refusal. It writes nothing. The same
check runs before the stores are published and after a run fetched them. It refuses:

| Code                          | When                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `configuration_unsupported`   | the configuration is older than version 5                                                      |
| `ref_collision`               | a configured ref collides with a governance ref                                                |
| `store_refused`               | a store's ref, tree, chain or history is not in the store form, or a record its reader refuses |
| `foreign_record`              | a verdict, role result or choice of another repository                                         |
| `choice_conflict`             | two choices for one pull request head                                                          |
| `contract_chain_unauthorized` | a broken chain, a narrowing without approval or an unlisted approver in the chosen package     |
| `stores_moved`                | a published ref moved while the stores were read                                               |
| `git_failed`                  | Git could not be read                                                                          |

Each package's chain is resolved with the base's `mergeGovernance.approvers`. Only a
[listed person](bot-accounts.md) can authorize a narrowing. The list can change while the
store only grows. If an approver is unlisted, `unauthorizedContracts` maps every digest of that
package to `contract_chain_unauthorized`. The choice writer, the publication check and the
shared queue reader for P and G refuse that package, including its older revisions. Other
packages remain usable. A broken link or an architect's narrowing still blocks publication,
even after an unlisted approver. A bot login fails the version-2 schema before chain resolution.

`store_refused` names the ref and the store's own reason in `detail`, `{ reason, digest, refusal }`:
`store_broken` for the form, the chain or a history that dropped an entry (digest and code `null`),
and `record_unreadable` with the digest the entry is named by and the record reader's code where the
reader refused it (`null` for bytes that do not hash to the name, are no exact UTF-8, or are not the
record's canonical text), for the contract store as for the governance stores. A Git failure while a
store is read is `git_failed`, named by its ref. The chain is followed by the parents the raw commits
name: each commit Git lists must name the next one as its parent and the last none, so a walk Git
cut short (a shallow boundary) breaks the store instead of hiding a commit. A store only grew when no
commit its tip reaches holds an entry the tip lacks or names with another blob (`checkStoreHistory`,
now also for the governance stores); a ref moved back to an older
commit is caught only against recorded tips (below). The tips are read before the stores and again
after, and each store's reader must have read the tip that is listed. A commit with an empty tree is
in the store form: it holds no record. The writer checks that the chosen contract is stored
and its chain authorized. The gate checks that the choice is the latest revision. With
several faults at once the first refusal answers; which one is first is not part of this note.

## The contract choice

The single-user default needs no contract choice. When the operator supplies an
explicit contract, the published choice still binds that PR head. Teams require a
choice. The governance record has this form.

| Field           | Form                                           |
| --------------- | ---------------------------------------------- |
| `schemaVersion` | 1                                              |
| `kind`          | `contract-choice`                              |
| `repository`    | repository                                     |
| `pullRequest`   | positive                                       |
| `head`          | object ID: the pull request head it is for     |
| `contract`      | digest of the contract head the operator names |

The record contains no account or free text. An explicit contract must exist in the
configured store. A conflicting choice for the same head fails with `choice_conflict`.
Choosing it again is idempotent. A superseded choice cannot authorise a merge.

## `temrax gate records`

The [launcher](../../scripts/pinned-gate.ts) runs this command from the pin. The base
determines the project mode. With the default single-user scope the command answers
`choice: null`. The projection check still applies to the stores. The command returns
the checked tips and never pushes. The launcher publishes the exact commits through
the pre-push hook.

The team approval store holds the confirmation of the predicted merge. The reader
checks the commit chain and the canonical records named by their digest. A malformed
entry refuses the store. See [verification contracts](verify-contracts.md).

The hook checks every record blob against the search
list; its one exemption is the router job ID of a verdict or role result (`job.id`, a UUID Temrax
makes), which is no session or thread identifier ([hooks](../../.githooks/README.md), "Record
refs").

## The reader in a run

`fetchPublishedRecords(git, remote, refs)` of the CLI lists the remote tips of exactly the published
refs (`listRemoteTips`; `ls-remote` matches by a name's tail, so only an exact name counts), fetches
exactly those that exist, each into the ref of the same name and without tags, into a repository
that holds none of them yet, and checks that each fetched ref names the listed tip
(`remote_moved` otherwise; the caller fetches again). Git runs from its full path without user or
system configuration, hooks, credentials or prompts, with object checks on transfer, and with one
transport: `https` for a URL without credentials, port or query, `file` for an absolute path. No
credential can reach a request: the repository's own configuration may hold only keys that start no
program and move no path (`repository_configured` otherwise, so no `http.*` header, cookie file or
credential helper of the repository applies), and Git runs with a home folder of its own that is
empty, so no `.netrc` and no user configuration is read; no proxy variable is passed on and
`http.proxy` is empty, so the request goes to the remote directly and no proxy URL's user and
password is sent. The run's repository is therefore one
whose configuration holds no credential, for instance a checkout that does not keep the job's token.
A ref the remote holds outside the list is never fetched. The run then runs the projection check, and
right before it reports it lists the remote tips again; a moved tip means a new judgement.

## Completeness as the gate reads it

The gate reads whole stores, and per role the record of the highest round alone decides
([gate](gate.md), "The judgement"). So a later blocking round at the same head is in the published
tip whenever it was written before the check: the launcher reads the local tips again right before
the enqueue and publishes again when one moved. A record written after that is not seen by the run;
the run's tips, read again right before its report, bound what it judged.

## Record tips and growth

A run records the tips it read as a `record-tips` document, version 1: `schemaVersion`, `kind`
`record-tips`, `repository` and `tips`, 0 to 16 `{ ref, commit }` sorted by ref, the refs in the
configuration's ref form and the commits of one object ID length. `parseRecordTips` reads it
exactly; `recordTipsOf` builds it from the checked tips. `checkGrowth(git, recorded, current)`
names each recorded store that did not only grow: `store_removed` when its ref is gone,
`store_rewound` when the recorded tip is not the current tip or one of its ancestors (a tip the
repository does not hold is no ancestor). A dropped entry within a chain is refused by the
projection check already. The gate publishes a snapshot of its current tips. Its successor checks
that snapshot against the fetched refs and rejects a lost entry, a missing ref or a rewind.
The snapshot belongs to one group. It contains no prior plans, case counts or test receipts.

## Trust boundaries

- External, read exactly: the local store refs, their commits, trees and blobs; the contract head
  file; the base's configuration; the remote's ref listing and the objects a fetch brings; the exit
  of Git; a stored `record-tips` document.
- Internal, trusted and out of scope: values between Temrax modules, such as the readers' answers,
  the configuration object and the tips one module hands another.

## Residuals

- Any account with write access can push, delete or replace a ref below `refs/temrax/`, and no
  ruleset covers them. A dropped entry fails the projection check. A rewind can only be
  detected against a known snapshot. A rewind undone between reads can go unseen.
- The commit times of the published chains are public.
- A record's truth (for instance a verdict's declared authors) stays what its note says it is.

## Evidence

Each case is a refusal with its twin: a ref outside the list is never answered or fetched, one whose
name ends like a listed ref included; a record its reader refuses; a commit of another identity,
message, header or parent count; a store that dropped an entry; a record of another repository; two
choices for one head and a choice for another head; a contract the store does not hold; an approver
revision and an unauthorized chain beside an architect revision; a superseded contract beside the
latest; a later blocking round at the same head beside round 1 alone; a grown, a rewound and a
removed store against recorded tips; the readers of `contract-choice` and `record-tips` with an
unknown version, every structural mutation, each bound and each rule (claim 8). A counter-test with
an oracle written by a separate author from this note decides the projection and completeness rules
over a matrix of store states.
