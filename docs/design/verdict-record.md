# Design note: the verdict record and its validity

Scope: the review's outcome as a lasting fact. The verdict record is written into its store, bound to
everything the review saw (REQ-REVIEW-005); the reader lists the verdicts of a pull request exactly;
and a pure function decides whether a verdict still counts (REQ-REVIEW-006). REQ-CORE-012, claim 6,
and claim 8 at the writing side. Not here: findings and the verdict line patterns, rounds and fix
levels, the observing mode, the report through the VCS adapter, the command `temrax review`, and the
gate. The record's schema is the one of the [governance records](governance-records.md); the
assignment it copies from is the one of the [review assignment](review-assignment.md).

## Placement

The register lets `review` (row 7) depend on `schema`, `core` and `router` only, so it cannot import
the digest store of `verify` (row 8). The store is a port, in the pattern of the VCS contracts:

- `@temrax/core/governance-store` holds the types only: `GovernanceStore<K>`,
  `StoredGovernanceRecord<K>` and the refusal `GovernanceStoreRefusal`.
- `@temrax/verify` implements the port on its digest store: `gitGovernanceStore({ repository, git },
kind)`, at the fixed ref `governanceRefs[kind]`. The gate uses the same store for acceptances and
  decisions.
- `@temrax/review` holds `writeVerdict`, `readVerdicts` and `verdictValidity`. The entry layer and
  the gate (row 9, which may import `verify` and `review`) build the store and pass it in.

## The store

`list()` returns every record of the store, sorted by digest. The ref must be well formed and not
symbolic, and before the first write it names nothing; otherwise it names a commit whose tree holds
only entries `100644 blob <digest>`, each object a blob whose bytes hash to its name. The reader
requires exact UTF-8 and canonical text. It reads standalone records with `parseGovernanceRecord`
and resolves [version 5 verdicts](governance-records.md#version-5-verdicts) against that same tree.
A missing, changed or unreferenced shared object refuses the whole list. A bad entry yields
`record_unreadable` with the digest and any reader code. Shared objects never count as rounds
or observations. A local list reads the tip only and cannot detect a ref moved back to an older
commit.

`add(record, admit?)` writes the record's canonical text, which the reader must accept first, as a
blob named by its digest, and moves the ref by compare-and-set on the old tip, as the digest store
does. This reader release refuses an explicit version 5 addition without moving the ref.
The review command continues to write version 4. Before each attempt, including retries
and repeated writes, the store checks the complete current snapshot. A version 4 retry
can proceed after a competing version 5 verdict only when both of its shared objects
resolve and admission succeeds. If `admit` throws, the ref stays unchanged. Adding
a stored text again leaves the ref unchanged and answers `{ digest, repeated: true }`.

The refusal reasons are `store_broken` (the ref, the tip or the tree is not in the store's form),
`record_unreadable`, `store_conflict` (the compare-and-set kept failing) and `git_failed`.

## The writer

`writeVerdict(store, input, config)` answers `{ status: 'written', digest, record, repeated }` or
`{ status: 'refused', reason: { code, detail } }`, and never throws for a domain case. The input is:

- `assigned`: the answer of `assignReview`;
- `request`: the router's request binding (`ViewBinding`) the job was sent with;
- `job`: the router's `JobResult`;
- `chain`: the router's switch chain `{ requested, switches }`, with `requested` the first profile of
  the job and `switches` the job's own list;
- `readProfile`: `strict` or `non-strict`, the read confinement the job ran under;
- `repository`, `pullRequest` and `round`.

`config` is the effective configuration of the base, the one `assignReview` read. The checks run in
this order; the first that fails decides, and nothing is written on any of them:

1. `review_unconfigured`: the configuration is older than version 5.
2. `ref_collision`: `collidingGovernanceRefs` names any kind for the configured approval, marker and
   contract refs and the observation namespace's ref root `refs/temrax/<namespace>`. The detail names
   the kinds.
3. `job_not_finished`: the job's result is not a finished review. The detail names its status and
   cause. A job that did not finish writes nothing, so its round stays free for a rerun.
4. `binding_mismatch`: the request binding, the assignment and the result's binding disagree on the
   base, the candidate, the view hash, the request hash, the diff, the attachments or the omissions.
   The detail names the field.
5. `checkUsedProfile(assigned, chain)` blocks: its code passes through (`switch_chain_invalid`,
   `requested_ineligible`, `fallback_ineligible`).
6. `invalid_record`: the built record fails the reader, for example a round of 0. The detail names the
   reader's code.
7. `round_taken`: the store holds a verdict with the same repository, pull request, role and round
   and another digest. The detail names that digest, also when the same verdict is stored beside
   it. The same content again is idempotent while no other verdict holds the round. A refusal of
   the store is `store_refused`, its detail the store's reason and, for an unreadable record, the
   digest and the reader's code.

Who numbers the rounds is the review command's matter; the writer only refuses a second, different
verdict in a round that is taken.

The record is the verdict of the governance records: its binding takes the base, the head (the
assignment's candidate), the view, the diff, the authors and the role from `assigned`; the repository,
pull request and round from the input; the request hash, the attachments in the router's order and
the omissions as `{ item, reason }` sorted by item from the request binding. The profile is
`{ requested, used, switches }` with `used` the answer of `checkUsedProfile`; the job is `{ id,
result }` with `result` the SHA-256 of the result's `result.json` bytes (`resultText`); then the read
profile, `team: null`, the family mode of the assignment, and the verdict line and finding counts of
the result.

## The reader

`readVerdicts(store, { repository, pullRequest })` answers `{ status: 'read', verdicts }`, the
verdicts of that pull request as `{ digest, record }` sorted by role and round, or a refusal:
`store_refused` as above, or `round_conflict` when two verdicts share the repository, pull request,
role and round (the writer never stores that). Verdicts of other pull requests are left out, not
refused.

A bad record refuses every read and every write of the store (fail-closed). The operator repairs the
verdict store's ref, `refs/temrax/verdicts`, in the repository; Temrax has no repair command for it in
this version.

## Review view

The router selects paths once from both Git commits after applying the release rules. The API and
checkout expose the same released files. Only withheld items inside the selection appear as
omissions. The view hash binds the selection rule, so rebuilding an old whole-tree verdict after
the pin gives `view_changed`. Each pending pull request needs one fresh review.

1. Keep every changed path on each side where it exists, including both names of a rename.
2. For each change under `packages/<name>/`, keep that entire package, including tests and manifest.
3. Keep `src/` and `package.json` of each workspace package that a changed file under
   `packages/*/src/` imports directly through `@temrax/<name>` or a relative path.
4. Keep the root files `temrax.config.json`, `package.json`, `pnpm-workspace.yaml` and every
   `tsconfig*.json` that exists.
5. Stream tree metadata and fetch blobs selectively up to 50,000 entries and 64 MiB by priority
   (changed files, resolved direct imports across JavaScript/TypeScript, Python, Go, Java, Kotlin,
   and Rust, plus C# priority-fill context), placing remaining paths in a metadata-only `listing`
   instead of failing whole monorepos with `view_too_large` (required items or omissions exceeding
   50,000 entries or 64 MiB still refuse with `view_too_large`).
6. If any path changes outside `packages/` and `docs/`, keep the whole tree within the fill budget.

## Validity

A version 4 or 5 verdict records the original pair for audit. To decide whether it counts,
review and gate use the same content comparison. The gate reads the current base and proposed
merge, under the release for the actual provider. It derives the role's changed paths from
the base configuration. Repository and risk assignments cover the entire change. A path
assignment covers its own paths, including tests and docs where selected.

The router fingerprints each side of a unit as SHA-256 of the UTF-8 JSON array of path,
Git mode and object ID. An absent side is null. Withheld entries participate without putting
their object IDs into the released view. Direct imports on either side include relative file
references, workspace entry points and literal Python module names in the project root,
source directory or local package. An unresolved workspace export binds the package
source. Neighbours, incidental root context and transitive imports do not by themselves
require another review. During a disjoint refresh, unchanged imports come from the base.
The stored key still records every resolved direct import. When comparing version 4 or 5 keys (`#609`),
an import stays bound if any role in the current base's `review.required` covers it or the pull
request changes it in either pair. A second review triggered by the order's risk tags covers
imports across the repository. Adding, removing, retargeting, or replacing a directly imported
symbolic link (even with identical bytes) invalidates credit by comparing the union of `before` and
`after` import paths (consulting the authenticated historical base when needed). Only an ordinary
unprotected direct import unchanged by the pull request can move on `main` without another review.
Authored deletions and renames invalidate credit, a withheld folder represents its protected
children, and a change to `review.required` or `qa.required` invalidates review credit and binds
round grants; `reopenedByCorrection` is replayed accurately across rounds. Computed imports and
other references the reader cannot resolve may go undetected. The judged files always count.

The key includes those sorted lists, the release rule digest, the canonical contract head
digest excluding the package label, and the actual reviewer profile (ID, provider, family,
model and effort). After applying the import rule above, a change to any remaining component makes
the verdict stale. The delta names the affected paths for the same role. An empty commit, a replay
and a merge of unrelated base changes keep the same original record. The repository and pull request
must still match. The highest round decides even after a revert.

For versions 1 to 3, first rebuild the original pair and authenticate the full recorded
manifest and paths under the current release rules. Project that pair under the same order
and role as the current pair. A different historical view is stale. Missing inputs give
unknown validity and block credit. Versions 4 and 5 use the stored key, the current projection, and (when
the base moves) the required path lists and authenticated historical base entries when needed to
detect symlink transitions. Role results keep their existing pair and view checks.

## Trust boundaries

External, read exactly: Git refs, trees and blobs of the store, and the record text, through the
store and `parseGovernanceRecord`. Internal, trusted and out of scope: `assigned`, the request
binding, the job result and its switch chain, the configuration, the read profile and `current`,
values passed between Temrax modules.

## The router

`JobResult` gains `switches`, the job's switch chain as dispatch recorded it: a read-only field beside
`result`, in the pattern of `probeExceptions`. `result.json` version 1 and dispatch stay as they were.

## Evidence

A refusal and its twin for each case: the candidate changed after the verdict; a base move inside the
view, and one outside it that stays effective; a view change; a fallback to an ineligible profile,
where nothing is written; a colliding ref; a second write in the same round (other content refused,
same content idempotent); and a record the store did not write. A counter-test with an oracle
written by a separate author from this note only decides a matrix of head, view and base changes
(inside and outside the view), rounds and the write refusals.
