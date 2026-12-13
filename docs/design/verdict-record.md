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
only entries `100644 blob <digest>`, each object a blob whose bytes hash to its name. Each blob is
exact UTF-8 text that `parseGovernanceRecord(text, kind)` accepts and that equals the canonical text
of what it reads. One entry that fails refuses the whole list with `record_unreadable`, naming the
entry's digest and, where the reader refused, the reader's code; no entry is ever skipped. The store
walks no history: that costs one Git start per commit, and a ref moved back to an older commit stays
undetected as in every digest store; the records are local.

`add(record, admit?)` writes the record's canonical text, which the reader must accept first, as a
blob named by its digest, and moves the ref by compare-and-set on the old tip, as the digest store
does. Before every attempt, also when the text is stored already, `admit` sees the list as `list()`
reads it; a throw from `admit` ends the write and changes nothing. Adding a stored text again moves
nothing and answers `{ digest, repeated: true }`.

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
5. If any path changes outside `packages/` and `docs/`, keep the whole tree.

## Validity

`verdictValidity(verdict, current)` is pure. `current` holds:

- `head` and `base`: the pull request's head and base now;
- `view`: `{ sha256, paths }` of the router's view of the verdict's own pair (`binding.base`,
  `binding.head`), built again under the release rules in force now. The view of the current pair
  would not do: a view hash covers its base commit, so it changes with every base move;
- `baseChanges` and `headChanges`: the sorted paths whose entries differ between `binding.base` and
  `base`, and between `binding.head` and `head` (`changedPaths` of `verify` gives them).

A verdict is stale for each of these reasons, in this order, each with its delta:

- `head_changed`: `head` differs from `binding.head`; the delta is `headChanges`.
- `view_changed` applies when the rebuilt hash or sorted path list differs from `binding.view`.
  The delta is the symmetric difference of the two path lists, or every path of the current view
  when the lists are equal.
- `base_moved_in_view`: `base` differs from `binding.base` and `baseChanges` meets
  `binding.view.paths`; the delta is that intersection. A base move outside the view, such as a
  change to a withheld item or a file the move adds, keeps the verdict effective.

The answer is `{ status: 'effective' }` or `{ status: 'stale', reasons, delta: { role, paths } }`, with
`paths` the sorted union of the deltas: the same role reviews those paths on the new pair. Its round
and scope are the review command's.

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
