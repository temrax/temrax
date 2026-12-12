# Design note: VCS and CI contracts in the core, bound merge

Scope: REQ-VCS-001 (separate VCS and CI interfaces), REQ-VCS-006 (`vcs-local`), the first step
towards REQ-GATE-001, REQ-GATE-011 and REQ-GATE-012 (merge only the bound base, head and tree;
merge through a queue where there is one); records
[0002](../architecture/adr/0002-modules-and-dependencies.md) decision 14 and
[0012](../architecture/adr/0012-vcs-and-ci-adapters.md) decisions 2, 6 and 7. The first domain
consumers, `review` and `gate`, need these contracts in the shared kernel. No platform adapter and no
CLI command is added.

## Core contract

`@temrax/core/vcs` (`packages/core/src/vcs.ts`) holds the contracts that lived in
`@temrax/vcs-local` until now. `./ci` keeps the verify-dispatch `CiAdapter`; the commit status `Ci`
below is a separate, smaller contract and the two are not merged here.

- Moved unchanged: `RevisionPair`, `PullRequest` (`version: 1`), `Vcs.openDraft`, `Vcs.read`,
  `Vcs.ready`, `Ci`, `CiStatus`, `disabledCi`, `localCi`, `Adapters`, `AdapterRefusal`.
- `merge(request: MergeRequest): Promise<MergeResult>`. `MergeRequest` is `{ id, base, head, tree }`:
  the request number and the reviewed base commit, head commit and tree, each a 40-character
  lowercase object ID. `MergeResult` is `{ outcome: 'merged' | 'enqueued', pull }`, where `pull` is
  the request as stored after the call.
- `PullState` gains `queued`: the request waits in a merge queue.
- `RefusalReason` gains `base_mismatch`, `head_mismatch` and `tree_mismatch`. `stale_base` keeps its
  meaning: the target moved off the bound base.

The stored request keeps `version: 1` with the added state. Nothing is published, its only reader
is `vcs-local`, and an older reader refuses `queued` as `unknown_state`, so the change fails closed.
There is no JSON Schema for the stored request.

## Adapters are injected

Domain packages (`review`, `gate`) take `Adapters` or a `Vcs` as a parameter and import only types
from `@temrax/core/vcs`. The entry layer builds the adapter from configuration and passes it in, the
way it composes stack adapters in `packages/cli/src/stacks.ts`. The dependency table alone governs
who may declare an adapter: rows 5 to 10 cannot, the bench and the entry layer can. The earlier rule
that only the bench may declare `vcs-local` is gone with the move.

## Choosing CI on the host

`review status`, `review run`, `gate` (including `--preliminary`), `gate accept`,
`verify approve`, `verify confirm` and `doctor` take `--ci github-actions|none` independently
of `--vcs local|github`. The defaults are `local` and `github-actions`. Choosing Actions
starts no workflow. Only the GitHub VCS choice requires `--gh` on these commands.
Like VCS, CI stays a command-line choice until a second CI platform warrants a configuration
field. The configuration version stays unchanged.

In single-user mode `--vcs github --ci none` still allows review, local gate decisions
and platform diagnostics. The gate still requires its usual evidence. The `noneCi` adapter
in `@temrax/core/ci` rejects dispatch, collection (including artifacts) and status with
`ci_unavailable`. No operation returns a synthetic result. The older `disabledCi` status
belongs to the foundation bench replay. It never answers for `--ci none`.

`observe` also takes `--ci`. Its optional GitHub source reads workflow runs, so selecting
that source by option or environment with `none` gives `ci_unavailable` before collection.
Local observation needs no CI. The Actions jobs `gate queue-plan`, `gate queue-run`,
`verify queue-run` and `verify --ci-shard` stay bound to Actions and reject the option.

The [team preset](operating-presets.md) requires the server workflow. A team base refuses
`none` with `team_ci_required` before review, judgement, acceptance or plan approval.
Observation uses its project configuration. Doctor names the provider in `ci.adapter`
and reports a blocking error before probes if either configuration requires team mode.

For a [team review](team-accounts.md), `reportReview` reads the acting VCS account
immediately before calling `Vcs.report` for a new or reused verdict or role result.
The [whole login](bot-accounts.md) must match the record's `team.account` ignoring
ASCII case. Only v3 can name a bot. A failed lookup, absent
attestation or different login gives `account_mismatch` and leaves the report store
untouched. A verdict already written remains available to its developer. Single-user
reporting needs no account lookup.

## Binding

`merge` checks, in this order:

1. A bad request number or object ID is `invalid_input`; an unknown request is `missing_pr`.
2. The binding:
   - `base` other than the request's base is `base_mismatch`;
   - `head` other than the request's current head is `head_mismatch`;
   - `tree` other than the tree the merge would publish is `tree_mismatch`. In `vcs-local` this is
     the tree of `head`, because the merge is a fast-forward.
3. The state:
   - `merged` answers `merged` again and `queued` answers `enqueued` again, both only after the
     binding matched;
   - any state other than `ready` is `wrong_state`.
4. The target: `main` other than `base` is `stale_base`; `base` not an ancestor of `head` is
   `non_fast_forward`.
5. Publication is one `update-ref --stdin` transaction. It compares the request ref with the value it
   read and `main` with `base`. A lost race is `concurrent_edit` or `stale_base`, as before.

A refusal changes neither `main` nor the stored request.

A platform adapter reads `base` and `head` as the pull request's current commits and passes the
expected head to the platform call. A platform adapter cannot enforce the tree condition before a
direct merge. The GitHub adapter therefore refuses direct merges and only enqueues with the expected
head ([vcs-github](vcs-github.md)); its tree is the merge tree of base and head, computed locally.
The check of the tree a queue builds belongs to the queue's own required check, a later package. The
core adds the refusal reasons `wrong_target` (another target branch), `queue_required` (no merge
queue, so no merge) and `unsupported` (an operation the adapter does not offer).

## Enqueued and merged

`createLocalVcs(path, { queue: true })` creates a repository with a merge queue. The choice is stored
in the bare repository (`temrax.mergeQueue`), so `openLocalVcs` and the merge command read it.

- With a queue, `merge` runs steps 1 to 4, records `queued` with one compare-and-set and answers
  `enqueued`. `main` does not move.
- `land(id)` is the platform's side of the queue and exists on the local adapter only, not in the
  core contract. A request that is not `queued` is `wrong_state`, a landed one included. `land`
  repeats step 4 and publishes the stored head as in step 5, whose tree is the tree bound when it
  was enqueued: the answer is `merged`. If the target moved, the request goes back to `ready` (it
  leaves the queue) and `land` refuses with the reason.
- Without a queue, the single-user `merge` publishes at once and answers `merged`. The transaction
  also verifies that no [serialized merge](#serialized-merge-without-a-queue) holds the target.

## Target capabilities

`Vcs.readTarget(id)` returns the request and its `VcsCapabilities` together. The GitHub adapter
reads queue availability from the same platform response as the request. These entries describe
support. The repository's actual protection settings need their own check.

| Capability                            | Local bare repository                                    | GitHub                                  |
| ------------------------------------- | -------------------------------------------------------- | --------------------------------------- |
| Queue                                 | `local-queue` when enabled, otherwise `serialized-merge` | `available` or `blocked` on this target |
| Required check                        | `local-gate`                                             | `available`                             |
| Check status with SHA                 | `local-ci`                                               | `available`                             |
| Draft status                          | `available`                                              | `available`                             |
| Code-owner approval                   | `blocked`                                                | `available`                             |
| Sole writer                           | `single-user-repository`                                 | `blocked`                               |
| Conditional update of target and lock | `available`                                              | `blocked`                               |

In team mode `teamMergePath` prefers the queue. Its substitute requires both sole-writer
operation and a conditional update. Without these guarantees the team path is `blocked`.

## Serialized merge without a queue

For REQ-GATE-017 and REQ-VCS-004, the gate needs the target lock **before** it judges.
Without a queue, the serialized merge job is the server gate whose stage the `queue-gate` record sets.
`Vcs.withMergeLock(request, strategy, run)` scopes one judgement and its publication to one
acquisition. A platform queue takes precedence. A platform without either a queue or protected
write access for the gate alone and a conditional update cannot support team merges.
`vcs-local` emulates the sole writer in a single-user bare repository
([0012](../architecture/adr/0012-vcs-and-ci-adapters.md), decisions 5–7). It cannot protect
against another user with raw write access to that repository.

1. For the local target `main`, Git creates `refs/temrax/merge-locks/main` by compare-and-set
   from absent. Its value is the object ID of a blob naming the pull request and a fresh random
   nonce. That ID is the holder's token. A concurrent acquisition fails with `lock_held`.
2. The adapter reads the ready request under the lock, checks base and head, and requires the
   target to equal the base and be an ancestor of the head. A diverged branch must integrate
   current main first (`non_fast_forward`). This ancestry makes the merge tree exactly the head
   tree in both strategies. `fast-forward` uses the head commit. `merge-commit` makes a
   deterministic two-parent commit with that tree, base first and head second.
3. The callback receives the candidate commit and its binding. The gate must recheck verification
   on that commit and call `publish` only for a current, open decision of the required gate.
   The adapter checks the decision's request, base, head and tree. The callback cannot choose
   another commit to publish.
4. One `git update-ref --stdin` transaction moves `main` from the expected base to that commit,
   replaces the exact request tree read in step 2 with its merged state, and deletes the lock
   only at the holder's token. The request tree binds the head in `pr.json`. The revision refs
   retain objects for garbage collection. A moved target (`stale_base`), changed head
   (`head_mismatch`) or missing or replaced lock (`lock_lost`) invalidates the decision.
   No part of the transaction lands. A retry acquires a new lock and judges again.

### Interrupted judgement

Returning without publishing or throwing releases only the matching token. A process that dies
can leave a lock. Age never permits takeover. In the bare repository the operator inspects
`git rev-parse --verify refs/temrax/merge-locks/main` and `git cat-file blob <token>`, then
confirms that the named job has stopped. To release that specific acquisition, use the inspected
full object ID in `git update-ref --no-deref -d refs/temrax/merge-locks/main <token>`. If the
comparison fails, leave the new holder alone. Start a fresh judgement after recovery.

## `vcs-local` and the bench

`@temrax/vcs-local` depends on `@temrax/core`. Its root entry is the adapter (`createLocalVcs`,
`openLocalVcs`, `LocalVcs` with `land`); `./merge-command` stays.

The command takes `<repository> <id> <base> <head> <tree>`. It writes `{ outcome, pull }` to stdout
with exit 0, or `{ reason }` to stderr with exit 1, and exit 2 for a storage error.

The bench replay passes the shelf's base, head and tree. `toy-lantern` still merges, and
`toy-windmill` is still blocked with `stale_base`.

## Tests

- The existing adapter tests keep every assertion. Only their imports and merge calls change.
- One refusal per binding field: `base_mismatch`, `head_mismatch` (also after the stored head
  changed) and `tree_mismatch`. A second merge with a wrong head on a merged request is
  `head_mismatch`, not `merged`.
- Queue mode: `enqueued` without moving `main`, `read` shows `queued`, `land` gives `merged`, and a
  land after the target moved puts the request back to `ready`.
- A counter-test with an oracle written separately from this note: a matrix of requests (each field
  right or wrong, `main` moved or not, queue on or off) against the adapter.
