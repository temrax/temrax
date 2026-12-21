# Recheck, case counts, aggregate run and marker

Scope: REQ-VERIFY-009, REQ-VERIFY-014, REQ-VERIFY-015 (single-user part), REQ-VERIFY-016,
REQ-VERIFY-022, REQ-VERIFY-023 and REQ-VCS-007, in `@temrax/verify`. The records of
[the verify contracts](verify-contracts.md) stay version 1 and unchanged; nothing here adds a field.
Not here: the CI adapter, the `verify` command and the P4 evidence, the move of this repository's
configuration, and the known-failing refresh of REQ-VERIFY-012.

## Case counts (REQ-VERIFY-016)

Case counts describe the current run. The inventory supplies listed counts. For runners
without list mode the receipts supply the totals. The result reports executed and reused
cases. A change in count or a missing comparison never requires a separate approval.
Missing current inventory, failed tests and incomplete receipts still prevent a green record.

## Verification run and observing mode (REQ-VERIFY-022)

`runVerification` reads `effectLevel` from the base. It counts cases, admits the plan,
executes it and stores the result with the green record for a passed run. Both modes use the same
verdict and counts; observing records `mode` `observing`, `gateValid` `null` and never blocks,
required records `gateValid` true only for `passed` and blocks otherwise. Both record their result.

**Green record.** A passed run records its binding, scaffold, approval, run,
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
journal breaks them all. The candidate must have the recorded tree or be a merge of a commit with
that tree and the new base. This includes an empty commit or a replay with unchanged bytes and
modes. The original head stays on the record. The old base must be an ancestor of the new base.
The moved paths (old to new base) must be disjoint from the plan's changed paths. The merge tree
must equal the recorded tree with the moved paths taken from the new base.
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
compare-and-set or past an unfinished run, a missing case inventory, a measurement
outside the exclusive window, observing mode that
blocks or changes a result. Internal boundary, trusted: values between Temrax modules. Out of scope:
performance, the team server.
