# The router job record

Package M1.A1c2. Every live model call the router makes reaches the observer when collected,
profile probes included: attempts through `router-result`, probe calls through the job record and
its adapter `router-job-record`. Tests and fixtures emit nothing: the router never writes to the
observer, and the path stays a pull.

A review or a QA job that runs wraps this record in [version 3](review-queue-time.md) with
the job and native slot intervals. `readRouterJobRecord` reads either version.
`parseRouterJobRecord` returns the validated version 2 projection for both.

## The record (`packages/schema/router-job-record-v2.schema.json`)

- `schemaVersion: 2`, `kind: "router-job-record"`, read exactly by `parseRouterJobRecord`.
- `result`: the SHA-256 of the job's `result.json` bytes, or null for probes without a result
  (`doctor`).
- `readConfinement`, `probes`, `probeExceptions`, `deny`: as the probe record held them.
- Each probe entry adds `provider` and `call`: null when the probe started no client run (a
  remembered qualification, a probe that stopped before its client), else the call in the form an
  attempt of `result.json` has: `usage`, `priceCatalog`, `apiEquivalentCostUsd` and `amountPaidUsd`,
  each null when unknown and never zero. A subscription call's paid amount is unknown.
- `attempts` (per attempt: profile, channel, billing) and `switches` (the switch chain in the form
  the verdict record keeps): optional, reserved by M1.A1c2 and written since M1.A2 by `route` and
  `review run` for every job that ran, an empty list when nothing ran. `doctor` writes neither.
  Every value is closed: identifiers, channel names, billing and the three switch reasons; a chain
  with any other reason is left out, never written wrong.

Version 2 is the first record with a schema. Earlier probe records with
`schemaVersion: 1` had no schema. Readers treat them as an unknown version
(REQ-CORE-002 and REQ-CORE-004).

## Written for every job

- `route` and `review run` write it beside their result as `job-record.json`, or at
  `--probe-record` when given.
- `qa` has no result file. Its result and its job record are only kept in the state folder
  `router/results`, where the two commands above keep a copy, too. Each level of that folder must be a
  real folder. Behind a link or a file nothing is written, and the output names `result_not_kept`.
- `doctor --probe-profiles` writes it under the CLI's state, in
  `job-records/doctor-<id>/job-record.json`, and names it in its report (`jobRecord`).
- A record that cannot be written changes neither the job's result nor its exit (claim 7); the
  output line then names no record.

## Collected (`temrax observe --router-job-records <folder>`)

- Files named `job-record.json`, or `probe-record.json` as the pinned review starter names it, below
  the given folders.
- A record goes with its result: journaled with the delivery its result was journaled with. It
  waits for a later run while its result waits for its delivery or was not handed over in this run.
  A record without a result has no delivery.
- No double count: a result whose job record is read has its probe calls there, so the inferred
  probe-gate gap of `router-probe-gate` is not read for it. A result without one keeps that gap.
- A record of version 1 or of another form is one gap of the adapter, and its result keeps the
  inferred gap.

## The adapter `router-job-record` (adapter version 1, format version 2)

- Per probe with a call, at place `probe-<n>` (its index in the record): a `usage` event with
  provider, model, billing and tokens, or a usage gap; the API equivalent as a `cost` event when
  known; the amount paid as a `cost` event, or one cost gap at `probe-<n>-cost`.
- The events' record identity is the job's result digest, so the observer finds a job's probe calls
  beside its attempts; a record without a result is identified by its own bytes.
- No event for a probe outcome, a billing switch or a model fallback, and no new event kind: they
  stay in the record.
- Each attempt's billing (M1.A2): `attemptBillingsOf` gives the record's `attempts` to the
  `router-result` source of the same result (`routerResultSourceFor`), so each attempt's `usage`
  event carries the billing that result version 1 cannot know, and its amount paid follows that
  billing. It applies only when the record's attempts are the result's: as many, in order, on the
  same channels. A result should be collected together with its record; one journaled earlier
  without it keeps its first events, and the difference shows as a disclosed gap, never as a
  changed figure.

## Valued in the report (`packages/observer/src/analysis.ts`)

Probe calls are valued as attempts are (`valueAttempt`): paired with their recorded API equivalent
through the result's outcome, and counted in the cost of the delivery the result belongs to, with
their gaps disclosed. A probe call whose record names no result is valued from its usage alone and
stays unattributed.
