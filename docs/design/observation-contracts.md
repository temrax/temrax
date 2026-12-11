# Design note: observation contracts

Scope: the contracts the P2 observation packages build on. REQ-OBS-002, -003, -005, -006, -009,
-011, -012, REQ-SPEC-013 (schema part) and REQ-CORE-011 (telemetry part); claim 8 at every new
boundary. Records [0005](../architecture/adr/0005-interfaces-and-schemas.md) decisions 3, 4, 6 and 8,
[0008](../architecture/adr/0008-persistence-and-state.md) decisions 2 and 8,
[0013](../architecture/adr/0013-fail-open-observer.md) decisions 3, 5, 8–10,
[0014](../architecture/adr/0014-configuration-and-procedure-pack.md) decisions 1 and 11. Written new;
journal, storage, privacy filter, adapters, valuation and report are later packages.

## Observer event, version 1

`@temrax/schema/observer-event` with `observer-event-v1.schema.json`. `parseObserverEvent(text)` and
`parseJournalEntry(text)` return the typed record or throw `ObserverEventRefusal` with a fixed code
(`invalid_json`, `invalid_document`, `unsupported_version`, `secret_value`, `free_text_refused`).
Checks run in the order of the configuration reader: size, JSON syntax, duplicate and prototype keys
and fixed secret shapes over every decoded string, exact integer version (below 1 invalid, above 1
unsupported, never read as 0 or 1), closed structure, then semantics (calendar timestamps, kind
rules). The observer excludes a refused record and reports a gap; it never blocks.

Envelope: `schemaVersion`, `kind`, `eventId` (SHA-256 of the emitter's stable source identity),
`occurredAt` (UTC or `null` when the source has no time), `observedAt`, `stream` (`operational` or
`evaluation`, REQ-OBS-012), `source` (`adapter`, `adapterVersion`, exact `formatVersion`) and
`context` (optional `delivery`, `cut`, `run`, `role`, `client`, `session`). Kinds, with fixed
English IDs:

| Kind                   | Carries                                                                                          | Serves                    |
| ---------------------- | ------------------------------------------------------------------------------------------------ | ------------------------- |
| `usage`                | provider, model, billing route, five token counts, each a count or `null`                        | REQ-OBS-003, REQ-OBS-005  |
| `cost`                 | basis (`api_equivalent`, `amount_paid`), amount in USD, price catalog                            | REQ-OBS-003, REQ-OBS-011  |
| `time_span`            | span, `start`/`end`, phase, `work`/`wait`, wait reason                                           | REQ-OBS-003, REQ-SPEC-013 |
| `intervention`         | class and count                                                                                  | REQ-OBS-011               |
| `review_outcome`       | operation, status, verdict, finding counts, result hash                                          | REQ-OBS-004 input         |
| `verification_outcome` | run, status, completeness, gate validity, candidate commit                                       | REQ-OBS-004 input         |
| `merge`                | delivery and merge commit                                                                        | REQ-OBS-004 input         |
| `spec_run`             | cut ID, `start`/`end`                                                                            | REQ-SPEC-013              |
| `delivery_cut`         | delivery with its cut ID, or an explicit `no_spec`                                               | REQ-SPEC-013              |
| `amendment`            | cut, `amendment`/`late_question`, `avoidable`/`unavoidable`/`unknown`                            | REQ-SPEC-013              |
| `gap`                  | dimension, reason (`unknown_format_version`, `invalid_record`, `missing_usage`, …), record count | REQ-OBS-005, claim 13     |

Role time and usage per cut come from `time_span` and `usage` with `context.role` and `context.cut`.
A missing value is `null` or a `gap`, never zero. A `usage` record needs at least one count; a
`gap` alone may carry a `null` format version. A journal entry wraps one event with `sequence`,
`recordedAt` and the SHA-256 of the previous entry (`null` only at sequence 0).

**Privacy by shape (REQ-OBS-006, -009, claim 20).** No field holds a prompt, answer, path or
transcript. Every string is an enum, timestamp, digest, version or identifier
(`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, so no space, slash, colon or drive). `context.session` is a
64-digit hex pseudonym, so a raw session ID is refused. The only free text is an optional
single-line `note` of at most 256 characters on `intervention` and `amendment`; the parser refuses it
unless the caller passes `{ freeText: true }`, which the observer derives from the configuration.

## Review, gate and verification records as sources

This proposal extends the collection of `temrax observe` (REQ-OBS-004, REQ-OBS-005). The journal
must support the same analysis after a queue artifact expires (REQ-OBS-020). Version 1 can
record outcomes and landings. It cannot preserve the two gate decisions needed to compare them.

### Records and their bindings

The collector supplies bounded bytes, their origin, the stream, observation time and the
repository's merge facts. Each adapter declares the record versions it reads and uses the exact
reader of its kind. The adapters need no checkout, clock, environment, network or running tool.
The same inputs give the same events on a workstation and on a server. Event IDs use the adapter,
record digest, event kind and place within the record. Paths, collection time and version
attributes stay out of identity.

- **Reviews.** Read `verdict` from `refs/temrax/verdicts` and `role-result` from
  `refs/temrax/results`. Check each blob against its digest and use `parseGovernanceRecord`.
  Bind by repository, pull request and reviewed head. Preserve the assignment's role and round,
  the profile used and the job's result digest. That digest links a router result to its review
  so a report counts its findings once. A verdict supplies the three severity counts. QA and
  role results supply a domain state and contribute no approval. A conflicting record for the
  same kind, pull request, role and round leaves that round unresolved.
- **Gate.** Read the launcher's `gate-decision` from the local `refs/temrax/decisions` and the
  queue's `decision.json` from the run artifact. Validate both with `parseGovernanceRecord`.
  Use distinct adapters for the two origins so identical decisions keep two event IDs.
  Keep the decision, effect level, structured reasons and canonical digest of each.
  The decision itself contains neither a group commit nor a timestamp.
- **Queue.** The accompanying `queue-run.json` supplies the run and attempt, group commit Q
  and the recorded queue entry. This output has no `schemaVersion`, so the adapter needs a
  named format for its exact recorded shape, as for the earlier verification format.
  Both reads must identify the same current entry, pull request and head H for a binding
  decision. Check the decision digest and subject against the run's repository,
  pull request, base B, H and tree T. Join Q to the pull request's merge commit and the delivery
  on the main line. This binds a verification of Q to the delivery reviewed at H while preserving
  Q as its candidate. A branch name or a title cannot establish this link. See the
  [queue gate's subject](queue-gate.md#the-subject).
- **Verification.** Keep the existing `verify-result.json` reading with `parseVerifyResult`.
  The result contains aggregate counts. For a green run, follow the green record's step digests
  into the evidence store or supplied run artifact. Check the digests, read the green and step
  records with `parseVerifyRecord`, and match the binding, run and step IDs before
  attributing a step. Preserve the outcome and fresh or reused origin. Never infer individual
  steps from counts or emit a second run for a step.

### What the journal can answer

In version 1, `review_outcome` holds the job result digest, operation, status, verdict and finding
counts, with the role in `context.role`. A `verification_outcome` holds the pseudonymous run,
candidate, status, plan binding as `complete` and the recorded `gateValid` at the run's end.
The default predicate requires the last verification before merge to have passed with
`complete: true` and `gateValid: true`, plus a last valid approval per observed review assignment
and at least one such assignment. An observing run with `gateValid: null` fails that test. Only an
actual landing supplies a `merge` with delivery, commit and merge time. A gate's `would-merge`
alone supplies no landing. The project predicate stays unchanged.

For each landed delivery, pair the local and queue decisions on repository, pull request, B, H
and T using the queue binding above. Compare their canonical digests for exact agreement as in
the [queue run](queue-gate.md#the-queue-run-of-temrax-gate). Two `would-block` decisions can
name different reasons. Their digests then differ even though the decision words agree.
Retain each side's reasons for the separate stage-specific comparison. A missing or ambiguous
pair leaves agreement unknown.

**Schema dependency.** The closed `merge` payload has only `delivery` and `commit`. Neither
captures a gate decision. The verification's `gateValid` describes one run and cannot distinguish
the two decisions, their effect levels or their reasons. The review payload also lacks the
round, profile and role's domain state, and the verification payload has no step records.
Replaying the journal therefore requires a versioned representation of these facts before
collection can cover them. A comparison kept only in the current report would disappear from
later analyses once the artifact expires. Identifiers and free text keep their existing meanings.

### Gaps and checks

An unlisted record version yields `source/unknown_format_version`. A malformed record, mismatched
digest or throwing decoder yields `source/invalid_record`. Missing evidence yields
`source/missing_source`. An unresolved delivery link leaves an attribution gap. A void queue run
provides no binding decision, even when `entry_landed` preserves a decision for diagnosis.
Keep unrelated valid events, leave unknown figures unknown and
use `null` for an absent occurrence time. Only allow-listed fields reach the inbox. No prompt,
response, raw run ID, path or diagnostic text is needed. The collector never writes evidence or
changes the outcome of review, gate or verification.

Contract tests should pair each recorded input with malformed and unsupported versions, then
replay the journal without the source files. Check a recorded decision pair and a changed reason,
a missing queue entry, and a bound green run with approvals before merge alongside its observing
twin. A source that throws must leave the other measurements and the measured operation intact.

### What M2.O5 needs from event schema version 2

The unit of comparison is a landed pull request. A `merge` identifies the landing, a queue
`gate_decision` links it to the reviewed head, and a local `gate_decision` completes the pair.
The journal holds both inputs so a later report can repeat the comparison.

#### Field conventions

These are the fields the record adapters emit. All objects are closed. Every field listed below
is required unless marked optional. A nullable field is present even when its value is `null`.
Alternatives in backticks are literal strings except for numbers, booleans and JSON `null`.
A missing required fact without a nullable representation gives a `gap`. Zero is a measured
count only. Version 1 entries retain their original shape and meaning. A reader treats facts
absent from that version as unknown and never rewrites the entry.

Reuse the [version 1 definitions](../../packages/schema/observer-event-v1.schema.json) for
`identifier`, `key`, `model`, `version`, `timestamp`, `digest`, `commit`, `count` and
`positiveCount`. Counts are safe integers starting at zero and positive counts start at one.
A digest is 64 lowercase hex digits. Git object IDs use `commit`, with the same width for
base, head, group and tree in a binding. In this section `hash` means SHA-256 of UTF-8 text,
in lowercase hex. Use the exact, validated repository name in `hash("repository\n" + name)`
for `repository` throughout. No path, URL or raw repository name enters an event.

| Envelope field    | Type and meaning                                                                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`   | Integer `2`                                                                                                                                        |
| `kind`, `payload` | One of the seven kind strings below and the corresponding object                                                                                   |
| `eventId`         | Digest using the stable source identity above                                                                                                      |
| `occurredAt`      | UTC timestamp from the record, otherwise `null`                                                                                                    |
| `observedAt`      | UTC timestamp supplied by the collector                                                                                                            |
| `stream`          | `operational` or `evaluation`                                                                                                                      |
| `source`          | Object with `adapter` (key), `adapterVersion` (positiveCount), `formatVersion` (version or `null`) and `clientVersion` (`null` for these adapters) |
| `context`         | Object from the table below                                                                                                                        |

Only a gap may carry `formatVersion: null`, when the format is unknown or cannot be represented.
Use `"1"` for each numbered format read here, `"recorded-1"` for the earlier verify reading,
`"queue-run-1"` for the exact unnumbered queue output paired with decision format `"1"`, and
`"git-1"` for the merge facts. A refused explicit version goes on its gap when representable.
It never falls back to an unnumbered reading. No version participates in event identity.

| Kind                           | Source adapter                    | Context fields                                                                              |
| ------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------------- |
| `review_outcome`               | `review-verdict` or `role-result` | `delivery`, `role`                                                                          |
| `verification_outcome`         | `verify-result`                   | `delivery`, `client` fixed to `verify`                                                      |
| `verification_step`            | `verify-step`                     | `delivery`, `client` fixed to `verify`                                                      |
| `gate_decision`, `gate_reason` | `gate-local` or `gate-queue`      | `delivery`, plus `run` for queue only                                                       |
| `merge`                        | `git-merge`                       | `delivery`                                                                                  |
| `gap`                          | Adapter of the failed reading     | `delivery`, `role`, `client` and `run` each optional, only where known from validated input |

`delivery` is an identifier, `role` the assignment key, `client` a key and `run` a digest.
The queue run pseudonym is `hash("queue-run\n" + repository + "\n" + id)` with the positive
run ID in decimal. The verification run is already in its payload. These adapters omit `cut`
and `session`. An unresolved delivery never gets a placeholder. The context table applies to
these adapters only, so existing router and earlier verification readings remain readable.

#### `review_outcome` (changed)

| Payload field | Type and meaning                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `operation`   | `review`, `qa` or `role`                                                                                                |
| `status`      | Job status `finished` or `blocked`                                                                                      |
| `verdict`     | `approve`, `request_changes` or `null`                                                                                  |
| `findings`    | Object of counts `blocker`, `major` and `minor`, or `null`                                                              |
| `result`      | Digest of the router result bytes, from `job.result`                                                                    |
| `record`      | Canonical verdict or role-result digest, or `null`                                                                      |
| `binding`     | Object with `repository` (digest), `pullRequest` (positiveCount), `base` and `head` (Git object IDs), or `null`         |
| `round`       | Assignment round (positiveCount) or `null`                                                                              |
| `profile`     | Used profile object with `id`, `provider`, `family` and `effort` (keys), and `model` (observer model string), or `null` |
| `roleState`   | `finished`, `owner_needed`, `blocked` or `null`                                                                         |

Only a finished review has a verdict and findings, and it requires both. All other combinations
require both fields to be `null`. Both governance sources require `status: finished` and
non-null `record`, `binding`, `round` and `profile`. A role result requires `qa` or `role` and its exact
`roleState`, even when that state is `blocked`. A verdict requires `review` and `roleState: null`.
The nullable additions let a router-only reading state what it lacks. Apply the observer's model
grammar even though the governance reader accepts a wider string. A refused value gives a gap.
Neither governance record supplies a time. Link by `result` to count a job's findings once.

#### `verification_outcome` (changed) and `verification_step` (new)

| Outcome payload field | Type and meaning                                                              |
| --------------------- | ----------------------------------------------------------------------------- |
| `run`                 | Digest `hash("verify-run\n" + result.run)`, preserving the existing pseudonym |
| `candidate`           | Git object ID of the verified commit, Q for a queue verification              |
| `status`              | `passed`, `failed` or `blocked`                                               |
| `complete`            | Boolean from `plan.bound`                                                     |
| `gateValid`           | Boolean or `null` for an unknown or observing gate                            |
| `mode`                | `required`, `observing` or `null` when unreported                             |
| `base`, `tree`        | Each a Git object ID or `null` when unreported                                |

A live result requires non-null `mode`, `base` and `tree` and supplies `timing.endedAt` as
`occurredAt`.
In this projection `observing` requires `gateValid: null`, as emitted by the writer. An
inconsistent pair gives an `invalid_record` gap. Only `true` can satisfy the default predicate.
The older `recorded-1` format keeps its existing status and completeness mapping, uses
`base_sha` and `tree` where present and has no mode or end time. A reread keeps the original
outcome ID. When the journal already holds the version 1 reading, its missing fields stay
unknown under the collector's first-reading rule. The step link works with either version.

A green record can name 4,096 steps. Write one event per validated step record, keeping the
outcome independent of which evidence files have arrived. The link is `delivery`, `run` and
`candidate` in the same stream. Check `hash(stepRecord.run)` against the live result's `run`
before applying the observer pseudonym. A missing step leaves a gap and never creates a run.

| Step payload field | Type and meaning                                          |
| ------------------ | --------------------------------------------------------- |
| `run`, `candidate` | Same digest and Git object ID as the outcome              |
| `step`, `record`   | Step ID and step-record digest, both digests              |
| `class`            | `build`, `static` or `test`                               |
| `attempt`          | Integer `1` or `2`                                        |
| `origin`           | `fresh` or `reused`                                       |
| `outcome`          | `passed` or `failed`, always `passed` for reuse           |
| `original`         | Original record digest for reuse, `null` for a fresh step |

Use the fresh receipt's `endedAt` as `occurredAt`. A reused step has no receipt time of its own.
Only passed steps can belong to a green record. A step without a proven run binding gives a gap.

#### `gate_decision` and `gate_reason` (both new)

| Decision payload field | Type and meaning                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `origin`               | `local` for `gate-local` or `queue` for `gate-queue`                                                               |
| `subject`              | Object with `repository` (digest), `pullRequest` (positiveCount), `base` B, `head` H and `tree` T (Git object IDs) |
| `group`                | Queue commit Q (Git object ID), `null` locally                                                                     |
| `attempt`              | Queue run attempt (positiveCount), `null` locally                                                                  |
| `digest`               | `governanceRecordDigest` of the complete validated decision                                                        |
| `effectLevel`          | `observing` or `required`                                                                                          |
| `decision`             | `would-merge` or `would-block` when observing, `merge` or `block` when required                                    |
| `reasonCount`          | Integer 0–1,024, zero exactly for `merge` and `would-merge`                                                        |

Queue events require Q, `context.run` and `attempt` together after the two entry checks above.
Include Q, run pseudonym and attempt in the queue event's place within the source, so reruns
remain distinguishable even with identical decisions. For local decisions all three facts are
inapplicable. The digest covers the [canonical record](governance-records.md), including all
inputs and reasons. The queue wrapper contributes no bytes to it. Neither gate event has an
occurrence time.

The reader limits each line to 65,536 UTF-16 code units. A decision with 1,024 reasons can
exceed that limit. Emit one `gate_reason` per reason, with the parent's source and context.
Use the parent event ID and position to identify the child, keeping even identical decisions
from different origins apart.

| Reason payload field | Type and meaning                                                |
| -------------------- | --------------------------------------------------------------- |
| `decisionId`         | Parent `gate_decision` event ID (digest)                        |
| `position`           | Integer 1–1,024 in the decision's ordered reasons               |
| `code`               | One of the gate codes below                                     |
| `role`, `surface`    | Each a key or `null` as recorded                                |
| `record`             | Digest of the record the reason concerns, or `null` as recorded |

The closed set of `code` values follows the [gate](gate.md) at this revision.
It contains `acceptance_missing`, `acceptance_stale`, `acceptance_unlisted`, `assignment_missing`,
`binding_mismatch`, `changes_requested`, `content_omitted`, `contract_unauthorized`,
`contract_unknown`, `family_ineligible`, `first_review_missing`, `gate_unconfigured`,
`image_changed`, `kinds_mixed`, `non_strict_review`, `record_stale`, `result_blocked`,
`result_owner_needed`, `role_unconfigured`, `round_conflict`, `state_unknown`,
`validity_unknown`, `verify_contract_mismatch`, `verify_missing`, `verify_observing` and
`verify_stale`. An unrecognized code gives an `invalid_record` gap and leaves the decision
incomplete. Never store diagnostic text as a code.

#### `merge` (changed) and `gap` (unchanged)

| Merge payload field | Type and meaning                                                       |
| ------------------- | ---------------------------------------------------------------------- |
| `delivery`          | Identifier equal to `context.delivery`                                 |
| `commit`            | Landed Git commit ID, Q for a queue landing                            |
| `repository`        | Repository digest or `null` when the collector lacks its verified name |
| `pullRequest`       | Landed pull request number (positiveCount)                             |
| `base`              | First parent's Git commit ID or `null` if unknown                      |
| `tree`              | Landed Git tree ID                                                     |

Use the merge's committer time as `occurredAt`. The collector supplies the repository identity
for the main line independently of the decisions being paired. The reviewed head comes from
the queue entry. A missing queue partner does not suppress a known landing.

The `gap` payload keeps the version 1 fields. These sources use `dimension` (`source` or
`attribution`), `reason` (`invalid_record`, `unknown_format_version` or `missing_source`) and
`records` (positiveCount of affected records). Use `attribution` only with `missing_source` for
an unresolved link. Use `occurredAt: null` without a trusted time. An absent partner makes
the comparison unknown even if no gap was recorded.

#### Replaying the comparison

1. Read one stream of the validated journal. Deduplicate identical readings by event ID and
   exclude conflicting readings. Reassemble each decision by `decisionId`. Require the same
   adapter and context as the parent and exactly one child at each position from 1 through
   `reasonCount`, with no extras. Require unique tuples ordered by `code`, `role`, `surface`
   and `record`, nulls first. Missing or inconsistent children leave the pair unknown.
2. For each `merge`, select the queue decision for the same delivery, repository, pull request,
   B, T and `group = commit`. Take H from this decision. Select the local decision for the same
   delivery and exact `subject`, including H. A moved base, different head or different group
   cannot fill a missing side.
3. Within each side, collapse repetitions that agree on subject, digest, decision, effect level
   and ordered reason tuples. Run, attempt and event IDs identify observations. Keep them out
   of the comparison. A missing binding, absent side, conflicting subject for Q or multiple
   distinct candidates on either side gives `unknown`. Never choose by journal order or by
   which digest would match.
4. For one complete pair, equal canonical digests give `equal` and unequal digests give
   `different`. Equal digests with different decisions, effect levels or ordered reason tuples
   indicate invalid evidence and give `unknown`. Compare the full digests even when a stage's
   separate reason count omits particular codes. For a delivery with several landings, report
   `unknown` if any pair is unresolved, otherwise `different` if any pair differs and `equal`
   if all agree. With no landing the result is `unknown`.

This is a derived measurement. It needs no artifact, Git query or additional event at replay
time and has no effect on the delivery predicate.

## Configuration version 2 and what the pinned router reads

`config-v2.schema.json` equals version 1 with `schemaVersion: 2` and one opened section,
`observation`: `destination` (`file` or `git-ref`), `namespace` (lowercase words joined by single hyphens, at most 32 characters), `freeText`
(boolean), `paths` (`shorten` or `pseudonymize`), `predicate` (identifier). Effective defaults for
version 2: `file`, `observation`, `false`, `pseudonymize`, `default`. No credential name may start
with `TEMRAX_OBS_`, the prefix reserved for observation variables.

`parseConfig` picks the schema by the exact integer version: 1 and 2 are read, 3 and above are
`unsupported_version`. `config-v1.schema.json`, its fixture and the effective version-1 result stay
byte- and value-identical (a test pins the schema's hash). The effective version is the project
layer's (1 without one); a per-run override of either version may change router fields only, so the
CLI's version-1 override keeps working beside a version-2 project.

The pinned router reads `temrax.config.json` at the review base with its own reader, which knows
only version 1 and refuses version 2. This repository's file therefore stays at version 1 until a
pin whose reader knows version 2 is set; a test loads it and asserts version 1. (Status: `pin-3`
and `pin-4` read both versions, and since `pin-4` the file is version 2 with the observation section
of own use; see [self-hosting](../delivery/self-hosting.md#the-observer-in-own-use). The test now
asserts version 2 and the router part under the route override.) A version-1 project
gets the version-2 observation defaults from `observationSettings`, without any change to its
effective configuration.

## Interfaces in `core` and the namespace

`@temrax/core/observation`, types and one pure function, dependency row 2 only, so adapters (row 3)
and the observer (row 10) both import it and never each other:

- `TelemetrySource`: `adapter`, `adapterVersion` and a `reading`, returning candidate events
  that the caller validates with `parseObserverEvent`:
  - `versioned`, for a record format Temrax writes and versions itself: exact `formatVersions`,
    `observeVersion(record)`, `decode(record, version, context)`; an unobserved or unlisted
    version yields a `gap` `unknown_format_version`, never a decode;
  - `structure`, for a client's own format (REQ-OBS-018): no version is listed or compared;
    `decode(record, context, outside)` reads each line by a closed reading of its members. A line
    outside it is a counted `invalid_record` gap, never zero, and `outside` learns the names of
    its unknown members, never a value. The client version is an attribute of each event, the
    version of the line that wrote it, in `source.formatVersion` while event schema 1 holds it.
- `ObservationDestination`: `kind`, `append(line)` and `lines()` raw lines for validation on
  read; no update or delete. Owner and resumption path per record 0008 decision 2.
- `observationNamespace(settings)`: the declaration verification excludes (record 0013 decision 3):
  Git refs below `refs/temrax/<namespace>/`, repository files below `.temrax/<namespace>/`, variables
  with prefix `TEMRAX_OBS_<NAMESPACE>_`; each stream gets its own subpath.

## Threat model and evidence

In scope: an invalid event or configuration accepted; an unknown version accepted or read as zero; a
version-1 configuration refused or changed in meaning; this repository's configuration forced to
version 2; a schema that admits prompts, answers or free text where forbidden; interfaces that let
an adapter import the observer. Out of scope: later packages' content, performance.

Evidence: claim 8 case pairs per boundary (event, journal entry, configuration 2, namespace): invalid
example and unknown version refused, valid twin accepted; version-1 compatibility tests; a second
review over the schema and loader files and a counter-test with an oracle written only from the
requirements and records.
