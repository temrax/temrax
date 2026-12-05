# Design note: recheck, case growth, aggregate run and marker

Scope: REQ-VERIFY-009, REQ-VERIFY-014, REQ-VERIFY-015 (single-user part), REQ-VERIFY-016,
REQ-VERIFY-022, REQ-VERIFY-023 and REQ-VCS-007, in `@temrax/verify`. The records of
[the verify contracts](verify-contracts.md) stay version 1 and unchanged; nothing here adds a field.
Not here: the CI adapter, the `verify` command and the P4 evidence, the move of this repository's
configuration, and the known-failing refresh of REQ-VERIFY-012.

## Case growth (REQ-VERIFY-016)

- **Counting.** `countCases` reads the stack adapter's `inventory` answer for every test step of the
  base plan: a `listed` step counts the cases of its files, a `not_listable` step is counted only
  after the run, and a `failed` step, a refused or an invalid answer is `inventory_missing`: nothing
  starts. The scaffold's inventory holds the listed cases: in total, per test kind and per group (a
  step counts once in the total and its kind, and in every group that holds it).
- **Threshold.** A count `c` grew past its basis `b` when `b = 0 < c`, or `100 · c > (100 + g) · b`
  with `g` = `verify.growthApproval` of the base's configuration; exactly at the threshold it did
  not (the approving architect decides). Dimensions: the total, each test kind and each group found
  on either side.
- **Basis.** The approval names it: `growth.initial` and `growth.previous` (scaffold digests). A
  basis equal to the plan's own scaffold is no growth; a named basis is read exactly from the
  approval store and must be of the same package; a missing one is `inventory_missing`, a foreign
  one `growth_unapproved`. Growth `approved` names its approver (the record reader requires one)
  and passes; growth `within` is checked.
- **Before the start** (listable runners): the scaffold's inventory against each basis scaffold's.
- **After the run, before any green result** (`not_listable` runners): in every dimension that holds
  a `not_listable` step, the cases the run's own reports show (every test step of the dimension)
  against the newest green run of each basis plan, the plan's own scaffold included (a rerun under
  the same approval is compared with its own earlier green run; only the first run sets the basis).
  Any other basis plan without a green run is `inventory_missing`; then only growth `approved`
  passes. Unapproved growth at either moment is
  `blocked` `growth_unapproved` and writes no green record.

## Verification run and observing mode (REQ-VERIFY-022)

`runVerification` composes the start: the base's configuration (read from Git at the base, never
from the candidate) gives `growthApproval` and `effectLevel`; then `countCases`, `admitPlan`, growth
before the start, `executePlan`, growth after the run, the green record and the verify result
(format version 1) in the evidence store. Observing and required runs are the same run with the same
verdict and counts; observing records `mode` `observing`, `gateValid` `null` and never blocks,
required records `gateValid` true only for `passed` and blocks otherwise. Both record their result.

**Green record.** Only after a passed run whose growth passed: binding, scaffold, approval, run,
mode and every obligation's step record, in the evidence store; then the passed result, then the
pointer `<journal folder>/<run>/green` (one canonical line). Every write is checked; a refused one
blocks the run `interrupted` and leaves no pointer.

## Recheck (REQ-VERIFY-009)

`recheck` decides whether a green record applies to a merge commit without execution: it has no slot
API, starts no step and writes nothing; it reads Git, the stores, the green run's journal and asks
the stack adapter (bound to the merge tree) `layout` and `affected`. In order: provenance and inert
repository configuration as at admission; the green record, its approval, scaffold, base plan and
contract head exactly from the stores; every obligation the approval runs has one step record of the
green run, passed, judged by the authority reuse judges originals by (`indexJournals` over the
journal folder: dispatch and its sequence, journal end, execution record; `recordedCompletion`:
report and outputs in the store, a confirmed and unstopped end; a reused one through the reuse list
to an original that is a `completeReceipt`, whose inputs did not move during its command); a torn
journal breaks them all; the candidate the green head or a merge whose parents are exactly the green
head and the new base (a commit on top of the head, an empty one included, was never verified); the
old base an ancestor of the new base; the moved paths (old to new base) disjoint from the plan's
changed paths; the merge tree equal to the head's tree with the moved paths taken from the new base.
Without movement it holds. With movement it holds only when no moved path is a rule path, the new
base's configuration bytes are the plan's, every moved path has a path class, and `affected` names
no test, group or unknown path for them; any of these is test impact (`stale`). Graph narrowing is
not used here: a narrowed group was still affected.

## Marker store (REQ-VCS-007) and aggregate run (REQ-VERIFY-014, -015)

- `gitMarkerStore`: `git.markerRef` names a commit chain whose tree has exactly the entry `marker`
  (mode `100644`, a blob with the canonical marker record). `read` reads it exactly; anything else
  (anything at the ref's path Git does not list, read without following a link) is
  `marker_store_broken`. `compareAndSet` writes only while the stored text equals `expected` (absent
  for `null`): a new commit on the tip and `update-ref` with the old value; a lost race is `false`.
- `aggregateStatus`: the merges since the marker are the first-parent commits after `lastGreen` up
  to the candidate; `collection.recommendAfter` only recommends, it never starts.
- `startAggregate`: needs the owner's assignment (candidate and start); a window other than the
  assigned one, a running marker or a start that is no ancestor refuses; the marker moves to
  `running` by compare-and-set, so of two starts exactly one runs.
- `finishAggregate`: only from this run's own `running` marker. A green record that
  `checkGreenRecord` accepts (every obligation of the approval with a receipt; a known-failing step
  left out does not count), bound to head =
  candidate and base = start (admission binds the changed paths to Git's difference of the two, the
  window's difference), whose approval runs every group and whose plan holds, by identity, every
  step `planChange` plans with the trusted adapter for a change of every path of the tree (a merge
  reverted later leaves no trace in the window's difference) moves `lastGreen` to the candidate;
  anything else frees `running` and keeps `lastGreen`. A marker that moved meanwhile refuses
  `marker_moved`.
- `releaseAggregate`: the operator frees a `running` marker of a named run; `lastGreen` stays.

## Measurement window and store failures (REQ-VERIFY-023)

A step that needs the window is dispatched only under a hold whose entry is the window; another hold
blocks it `window_missing` before anything starts, and the command runs inside that hold to its
confirmed end. An evidence store that refuses a write blocks the obligation `evidence_unwritable`
and stops the run (`interrupted`); its hold is released or kept as for any interruption.

## Threat model

External boundary, read exactly: marker refs and their Git objects, journals, green pointers and
receipts on disk, runner reports and listings, configuration. In scope: a recheck that executes; an
aggregate run that skips work since the marker or runs concurrently; a marker moved without
compare-and-set or past an unfinished run; unapproved case growth counted green; a `not_listable`
run green before its growth check; a measurement outside the exclusive window; observing mode that
blocks or changes a result. Internal boundary, trusted: values between Temrax modules. Out of scope:
performance, the team server.
