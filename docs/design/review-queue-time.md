# Review and merge queue time per delivery

This design extends the [process report](observation-contracts.md#delivery-process-in-report-version-3)
for REQ-OBS-003, REQ-OBS-014 and REQ-NFR-007. The unit is one delivery. A review round,
a stay in the queue and a workflow attempt have different clocks.

## Review

The [existing job record](router-job-record.md) binds attempts to a result digest.
Version 2 has no job timestamps. A verdict identifies the assignment, round and head
but supplies neither endpoint. Probe qualification, file modification and collection
times cannot date a review. The starter can reuse a verdict and its elapsed time
includes other work. Historical jobs without timing therefore have a time gap.

Extend the existing job writer shared by `review run`, `route` and `qa`. For a review or a QA
job that runs, write one v3 record in the same place. Its closed envelope contains
`schemaVersion`, `kind`, the complete v2 `record` and `timing`. Validate both layers
before handing the inner record to the existing probe and billing reader. This keeps
its event identities and costs stable. Leave other operations on v2. Timing has no
part in the result, verdict, exit code or evidence. A failed write cannot block a job.

- Capture UTC `startedAt` and `endedAt` around the single `runJob` call inside
  `runBoundJob`. This includes probes and retries once. Keep the attempt count
  separate. There is no duration per attempt.
- Capture the native slot acquisition separately as a nullable UTC pair around
  `waitForNativeSlot`. Report it as review waiting for a slot. Waiting before the
  command starts, including the starter's own slot, remains unknown. Neither time
  between rounds nor time since readiness establishes that wait.
- Require valid calendar times, start at or before end and any slot interval ending
  by job start. Missing timing leaves the corresponding measure unknown. Reject
  malformed or unsupported records as a whole.

A QA job reports the same two intervals in the phases `qa` and `qa_wait`. Its record binds it
by repository and pull request, as described under [records and their
bindings](observation-contracts.md#records-and-their-bindings).

Match the job ID and exact result digest to the review result and stored verdict.
Check the review operation, repository, pull request, base and reviewed head using
the [existing bindings](observation-contracts.md#records-and-their-bindings).
Keep role and round from the assignment. Count a result once across copies and
accounts. A reused verdict contributes no new time. A conflicting assignment or
a head without a witness leaves an attribution gap for the round. A result that no stored
verdict of the landed head names, such as one of an earlier round or a blocked one, keeps its
time by its own binding, as it keeps its cost. Preserve the existing delivery
predicate and report any uncovered round alongside the measured ones.

## Queue and workflows

For the selected landing, check the repository, pull number, merged state and head
through the GitHub VCS adapter. Match the local landing to the merge commit in
the [pull timeline](observation-contracts.md#pull-request-facts-from-github).
Use the existing bounded GraphQL timeline read independently of the Actions
reads. Keep the existing queue spans and their IDs. A removal closes just that
entry as a drop. Only the final entry still open at the confirmed merge ends as
a landing. An empty or inconsistent timeline supplies no measured stay.

Use the Actions adapter's `queueRuns` and `readPullRunTimes` on the same group
commit. Join by repository, `merge_group`, commit, run ID and attempt. Require
agreement across the two reads. Identify the required queue gate by its workflow
path and required-workflow URL, never by display text. Keep other group CI and
pull request CI separate. A drop proves elapsed queue time even when its group
commit is unavailable. Never assign the landed group's runs to that drop.

Measure a completed run only with explicit start and completion times belonging
to the entry. Keep last-update estimates separate. A workflow interval measures
the whole workflow, including any parallel jobs. A missing group, attempt or
endpoint leaves a gap for that part. Preserve independent facts when a read fails.
For `observe --ci none`, skip all Actions reads and report `ci_unavailable` as a
coverage gap. This change to observation leaves the server workflow requirement
for team delivery controls intact.

## Journal and reports

Keep the existing queue and CI events. Use v2 `time_span` pairs from separate
timing adapters for review work, native slot wait, gate and group CI. The private
team envelope already accepts them. Use the result digest as the review run ID.
Derive span IDs from that digest and activity, or from group, run, attempt and
phase. Pair edges within source, stream and delivery. Reuse the existing CI spans
for overall CI time. Classifying a run adds no second CI interval.

Use a source-specific `gap` with `missing_source` when CI is disabled. The report
maps that gap to `ci_unavailable`. A known job without endpoints gives `missing_time`.
Only times, fixed classifications, counts and identifiers enter the projection.
Discard titles, paths, URLs, logs and diagnostics before journaling.

The [team ref](team-observer.md) hashes span names, so a v1 queue span loses the
distinction between removal and merge. Add a closed v2 timing fact with a stable
fact ID, delivery and span pseudonyms, phase, endpoints and the applicable review
result digest or queue disposition. Retain the account binding, chain and strict
field checks. Reject extra members even when null. Read mixed chains without
rewriting old entries. Across refs, count identical facts once and exclude conflicts.
A legacy span with unknown disposition cannot prove a landing.

Show review work, slot wait, queue stays by outcome, queue gate and group CI in
JSON and Markdown, per delivery and summed. Retain round and stay detail. Take
the union of intervals within each phase of a delivery, then sum those figures
across deliveries. The queue includes its workflows. Never add their durations to
the stay. Apply the same union to overlapping CI waits. Use measured review and
gate time for their shares when the delivery denominator is known and positive.

Report measured subtotals with covered and expected counts where known. Show
partial coverage when a component is missing. With no measured interval use
`null` and a named gap, including in totals. Equal recorded endpoints can prove
zero. Keep `--report-version 2` and `3` as projections with their current JSON
and Markdown shapes. Version 4 adds the timing detail and totals. Keep the
measurement line and all cost figures unchanged.

## Schema files

All paths below are relative to `packages/schema/`. The private event and journal
formats remain unchanged.

| New file                              | Predecessor                                                                               |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `router-job-record-v3.schema.json`    | `router-job-record-v2.schema.json`                                                        |
| `observer-report-v4.schema.json`      | `temrax-observation-report/3` in `packages/observer/src/report.ts` (no standalone schema) |
| `observer-team-ref-v2.schema.json`    | `observer-team-ref-v1.schema.json`                                                        |
| `observer-team-report-v2.schema.json` | `observer-team-report-v1.schema.json`                                                     |

## Worked example

Two disjoint reviews of 40 and 25 seconds with slot waits of 3 and 2 seconds
give 65 seconds of review and 5 seconds of measured wait. A drop after 120 seconds
and a later landing after 600 seconds give 720 seconds in the queue. A 300-second
gate and 420-second CI run overlapping for 240 seconds cover 480 seconds within
the second stay. Removing the second job record leaves 40 measured review seconds
with one round missing. Removing both leaves review time unknown.
