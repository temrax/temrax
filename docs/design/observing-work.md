# Measuring a worker turn

The observer reads a [work result](work-result.md) as author work (REQ-OBS-003,
REQ-OBS-005). A blocked turn can cost as much as a finished one. Neither supplies
a review verdict or evidence for the delivery predicate.

## Which delivery owns the turn

`observe --router-results` selects the reader by the exact version of `result.json`.
Version 1 keeps its reader and probe accounting. Version 2 goes to a separate
`router-work-result` adapter and must pass `parseWorkResult`. A malformed record
gives `source/invalid_record`, an unsupported version `source/unknown_format_version`.
The version 1 adapter alone still reports version 2 as unknown.

The command resolves `binding.head` through the same Git history and decision records
as a reviewed commit. An earlier turn can be an ancestor of the delivered head.
The unique delivery must agree with `binding.delivery`. Without that agreement the
observer records `attribution/missing_source` and assigns no cost. An unresolved
head can be collected again after landing. Once bound, the job's measurements
replace its provisional gap in the report. Branch names are never evidence.

## What the journal retains

The run and span identifier is SHA-256 of `work-job`, a newline and the job ID.
Event IDs use this digest, the adapter, kind and position. A copy of the file
or a later collection therefore adds nothing. Two jobs in one conversation
remain distinct even when the head stays put. Only a session pseudonym leaves
the adapter. For a rollout this is the same thread pseudonym the client source uses.

The single attempt supplies [version 2 events](observation-contracts.md#observer-event-version-2)
with role `author`. Keep the input and output totals, model, effort and subscription
billing. Per-response context and token subdivisions remain unknown. Keep the
recorded API equivalent and catalog together. The amount paid is unknown. Missing
usage and prices have their own gaps. A channel accepted by the work schema needs
no entry in the review channel table, and a model needs no price to retain its
tokens. A channel outside the closed work schema invalidates the record.

## Job time and overlapping sources

Neither the version 2 result nor the version 2 router job record contains a clock
reading. The CLI takes turn times only from the two empty markers that work
status uses in the private state directory. The modification times of
`work/v1/jobs/<job>/started` and `ended` give the two `time_span` edges of phase
`turn`. Only a job UUID can select a directory. An unknown layout version or
missing, linked, nonempty or reversed markers yield `time/missing_time`. The
observer keeps the delivery binding, measured usage and cost in every case.

For valuation, a priced attempt covers client responses in that job's closed
window of the same session. A job can refine a Git window for the same delivery.
A continuation outside it remains independent. Without a common run or a matching
window, the session alone cannot establish overlap. The journal retains both
sources so the report can reconcile them in either arrival order. A missing or
unpriced attempt cannot displace a measured client response.
