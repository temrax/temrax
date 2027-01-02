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

The collection of `temrax observe` (REQ-OBS-004, REQ-OBS-005) records both gate decisions in
event version 2. The journal supports the same analysis after a queue artifact expires
(REQ-OBS-020). The report gives `gateAgreement` per delivery in JSON and a gate agreement
column in Markdown. Its values are `equal`, `different` and `unknown`.

### Selecting the sources

- `--record-repository <name>` selects local governance stores and first-parent landings.
  Supply the repository name used by the project, for example `toy-org/toy-repo`. This is
  independent of the checkout path and requires no platform call. Without the option and its
  variable, the GitHub address of `origin` supplies the name. The address must be written as one of
  `github.com` (or, for single-user projects with `githubHost` confirmed on the default branch, that
  confirmed Enterprise host) over HTTPS or SSH; every other one, and a second one, supplies none. A store that such
  a project does not have is then no gap.
- With that name, `--queue-runs <folder>` looks for `queue-run.json` and its sibling
  `decision.json` below the folder. An accepted pair can bind a result at Q even though
  Q is already on the main line. Its base and tree must match the landing.
  The pair establishes the reviewed head H. The stored gate decision that let a commit land
  establishes H for that landing. Alternatively, `--github-repository` can
  establish H for the selected pull request when the timeline confirms the repository,
  pull number and merge commit. A title alone cannot bind a verdict or a decision.
- With `--verify-results <folder>`, add `--verify-evidence <folder>` for step detail.
  Supply the local verification state folder containing `journal` and `evidence`. The
  collector matches the result's run by hash and follows its `journal/<store>/<run>/green`
  pointer. With no pointer, a bound gate decision can supply the green digest through
  `inputs.verify`. In that case the flat or sharded evidence directory alone suffices.
  An extracted artifact can also supply `green-record.json` and, for a single referenced
  step, `step-record.json` at its root. For a failed or stopped run, supply an explicit
  `step-record.json` per folder. The attempt must match the bound result's run.

Both folder options repeat. The corresponding project observation variables are
`RECORD_REPOSITORY`, `QUEUE_RUNS` and `VERIFY_EVIDENCE` with the namespace's variable prefix.
Collection never downloads an artifact. Rereading the journal needs none of these options.

### Records and their bindings

The collector supplies bounded bytes, their origin, the stream, observation time and the
repository's merge facts. Each adapter declares the record versions it reads and uses the exact
reader of its kind. The adapters need no checkout, clock, environment, network or running tool.
The same inputs give the same events on a workstation and on a server. Event IDs use the adapter,
record digest, event kind and place within the record. Collection time and version
attributes stay out of identity. For an unreadable entry with no bytes, the gap uses a
hash of its location. Inserting an earlier refusal cannot renumber existing gaps.

- **Reviews.** Read `verdict` from `refs/temrax/verdicts` and `role-result` from
  `refs/temrax/results`. Check each blob against its digest and use `parseGovernanceRecord`.
  Bind by repository, pull request and reviewed head. Conflicting head witnesses prevent
  attribution of reviews, role results and local decisions. Preserve the assignment's role and round,
  the profile used and the job's result digest. That digest links a router result to its review
  so a report counts its findings once. A verdict supplies the three severity counts. QA and
  role results supply a domain state and contribute no approval. A conflicting record for the
  same kind, pull request, role and round leaves that round unresolved. The events keep the
  version 1 fields of a verdict, and a version 4 verdict is read as such.
- **QA.** A QA plan judges no head. It is made for the merge base before there is a change, and
  that base can itself be the landing of an earlier delivery. Bind its record by repository and pull
  request alone, and its router result through the record's result digest, never through the
  commit. Each run counts, with its cost, its role and its time. A result that no record names
  counts nowhere. A record without a kept result still gives the role, and its cost is unknown.
- **Open cost.** A stored review or QA record says that a job ran. While the journal does not hold the
  result it names, the analysis counts that result once as `missing_usage` in the part `review` or
  `qa`, and the delivery is not complete. No gap event is stored, so reading the result later ends it.
  A result that was read and shows no call costs nothing. A record alone cannot show that a blocked
  job never called a model, so its cost stays open.
- **One result, one run.** Several records of one result are one run. A role, model or effort that they
  disagree about stays open.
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
  into the evidence store or supplied run artifact. Only a green record matching the bound
  result can request those step records. The collector never enumerates the evidence store.
  Unreferenced output, execution and report blobs stay unread. Check the digests, read the green and step
  records with `parseVerifyRecord`, and match the binding, run and step IDs before
  attributing a step. Preserve the outcome and fresh or reused origin. Never infer individual
  steps from counts or emit a second run for a step.

### What the journal can answer

In version 1, `review_outcome` holds the job result digest, operation, status, verdict and finding
counts, with the role in `context.role`. A `verification_outcome` holds the pseudonymous run,
candidate, status, plan binding as `complete` and the recorded `gateValid` at the run's end.
A stored decision to merge the landed content satisfies the default predicate by itself: the
required gate counted the tests and every review the project requires. For a merge without such a
decision, and for a merge that a subject names in a project with its own delivery pattern,
the default predicate requires the last verification before merge to have passed with
`complete: true` and `gateValid: true`, plus a last valid approval per observed review assignment
and at least one such assignment. An observing run with `gateValid: null` fails that test. Only an
actual landing supplies a `merge` with delivery, commit and merge time. A gate's `would-merge`
alone supplies no landing.

A queue's `merge` or `would-merge` for exactly the landed commit satisfies the default predicate
and `merged-router-approval` like a stored decision, because its reason count is zero. The commit,
its tree and its pull request must match, and the last attempt of each run decides. The event does not
say whether a review counted. The level is `tests + review` when an approving review is recorded.
Otherwise the report names no level.

The default predicate counts a review once by its job result digest. A matching router
result keeps its original role and time, even when the store is collected in a later run.
For a role with router measurements the original time ordering still applies. For a
store-only assignment use the highest recorded round within one repository, pull request,
reviewed head and role. Collection time never orders reviews. Version 1 journals keep
their original ordering, including an unknown order when untimed outcomes disagree.

For each landed delivery, pair the local and queue decisions on repository, pull request, B, H
and T using the queue binding above. Compare their canonical digests for exact agreement as in
the [queue run](queue-gate.md#the-queue-run-of-temrax-gate). Two `would-block` decisions can
name different reasons. Their digests then differ even though the decision words agree.
Retain each side's reasons for the separate stage-specific comparison. A missing or ambiguous
pair leaves agreement unknown.

The verification's `gateValid` describes one run. The comparison uses only the two decision
origins, their complete reason lists and the landing in the selected journal stream.
Its value has no effect on either delivery predicate.

### Gaps and checks

An unlisted record version yields `source/unknown_format_version`. A malformed record, mismatched
digest or throwing decoder yields `source/invalid_record`. Missing evidence yields
`source/missing_source`. A valid queue pair or store record awaiting a landing, or a store
record still awaiting proof of H, counts towards `recordsAwaitingBinding` and stays out of
the journal. Collection retries it on the next read. A conflicting binding on a known
landing leaves an attribution gap. A void queue run
provides no binding decision, even when `entry_landed` preserves a decision for diagnosis.
Keep unrelated valid events, leave unknown figures unknown and
use `null` for an absent occurrence time. Only allow-listed fields reach the inbox. No prompt,
response, raw run ID, path or diagnostic text is needed. The collector never writes evidence or
changes the outcome of review, gate or verification.

Contract tests pair each recorded input with malformed and unsupported versions and replay
the journal without the source files. The recorded comparison uses pull request 212.
Its local and queue decisions have the same canonical digest. Removing one reason from the
local block changes agreement to `different`. Losing a reason line leaves it `unknown`.

### Job times available to the observer

- **Review.** [Review and queue time](review-queue-time.md) joins the version 3 job
  envelope to the result and stored verdict. Older jobs lack endpoints. The starter's
  own wait remains unknown.
- **Verification.** [Verify result version 1](verify-contracts.md) already validates the
  UTC pair `timing.startedAt` and `timing.endedAt`. Its run pseudonym identifies one interval
  for the bound delivery. Adding step durations would count work twice and could include
  steps reused from earlier runs. The older `recorded-1` duration alone supplies no endpoints.
- **Queue.** The [pull timeline](#pull-request-facts-from-github) supplies stays and
  their outcomes. The Actions adapter identifies the required gate and other group
  workflows. Their durations overlap the stay. Last updates provide estimates only.

The [version 2 reader](../../packages/schema/src/observer-event-v2.ts) rejects `time_span`
and `time/missing_time` from `verify-result` and `gate-queue`. The separate `verify-timing`
adapter reads the same verify result and emits two version 2 edges of phase `verification`
and activity `work`. The span ID is the outcome's run pseudonym. Each edge ID depends on
the adapter, run, event kind and edge, so replaying a copy adds no time.

For a bound `recorded-1` input the adapter emits one `time/missing_time` gap. Verification
seconds stay unknown without a measured interval. The live `--verify-results` option
still accepts only version 1 and waits for the candidate's delivery before collecting
the outcome and its timing together.

## Observer event, version 2

[Version 2](../../packages/schema/observer-event-v2.schema.json) adds measurements while keeping
the version 1 privacy, exact number, line size and timestamp rules. The schema freezes on merge.
`readObserverEvent` and `readJournalEntry` in `@temrax/schema/observer-event` select version 1 or
2 by the exact integer on the line. The journal writer uses the event's version for its wrapper.
The two versions must match within an entry. They can alternate in one hash chain. Readers keep
the original bytes and values of old entries. Facts absent in version 1 remain unknown.

The version 1 readers `parseObserverEvent` and `parseJournalEntry` still refuse a version 2
line with `unsupported_version`. For an inbox reader this is a `source/unknown_format_version`
gap and the file stays pending. The same holds for versions above 2 at the dual reader. An
invalid line of a known version gives `source/invalid_record`. Neither case stops collection.

From this change, transcript, rollout, router result, router job and verification result adapters
write version 2. The inbox collector also writes its own gaps in version 2. Existing time, hook,
platform, operation and probe-gate writers and the generic telemetry reader's own failure gaps
can still write version 1. The record adapters below use version 2 when introduced. No upgrade
backfills events. Event IDs exclude versions. On reread the collector compares the fields common
to both versions, ignoring observation time and all version attributes including `clientVersion`.
It keeps the first reading. Within the journal and the current batch, two version 2 readings
compare the added facts too, even if a version 1 reading came first. A discarded duplicate is
never written back to the journal.

An added fact never costs a measured one. For the same input, keep the event ID, kind, measured
values and place of any gap that version 1 journaled. When a source value cannot represent a new
optional fact, the writer sets that fact alone to `null` on the same line. The reader still
rejects malformed event lines. The original checks on the source and its counters still apply.

### Usage, router steps and unchanged kinds

The envelope below applies to all kinds. For client lines `source.clientVersion` is the version
string of the line or `null` when absent, unrepresentable or shared by several lines of unknown
versions. Neither selection nor grouping depends on it. `source.formatVersion` names Temrax's
own reading, `"structure-1"` for the structural projections. On all other sources the
client version is `null`. The general context keeps the six optional fields of version 1.
Transcripts and rollouts supply the client and a session pseudonym. Router sources set
`client` to `router` and retain known attribution.

- `usage` keeps provider, model, billing and the five token counts. It adds required, nullable
  `effort` (key), `contextWindow` (positive token capacity), `contextTokens` (count of input
  tokens in the reported response context) and `cacheWriteTiers`. The last is either `null`
  or a closed pair of counts `fiveMinutes` and `oneHour` whose sum equals the reported
  `tokens.cacheWrite`. A transcript gives its message input and tier split. A rollout gives
  the reported window and the last response's input. Neither uses a cumulative total as
  context size. An aggregate router call has no per-response context or tier split. The split
  prices each write at the rate of its lifetime. Without it the amount is a range. An answer of Claude
  Code at another speed than `standard` has no price of its own in the list, so it leaves a `cost` gap
  (`missing_cost`) beside its usage.
  All four writers use `null` for an effort outside the key grammar or refused by the privacy
  rules. A missing or inexact context count, a nonpositive window and a split without a matching
  cache-write total leave just that field unknown. The rollout chain continues. Transcript
  copies agree on model and exact usage. Effort comes from the first copy and never groups them.
- `router_step` comes from `router-job-record`, format `"2"`, without a time. Each step has
  `result` (digest or `null` for a standalone job) and `position` (one-based index in its
  source list). A `step` of `probe_outcome` carries `channel` (key), `billing` (`api` or
  `subscription`), `passed` (boolean), `qualification` (`remembered`, `qualified`, `probed`,
  `failed` or `null`) and `outcome` (the closed job record v2 outcome class or `null`,
  always `null` on success). Count probes even without a call. A `step` of `billing_switch`
  carries `from` and `to` billing values and `reason` (`unavailable`, `credit_exhausted` or
  `spending_limit`). Billing must change. Omit model switches, diagnostics and raw job IDs.
- `cost` (basis, amountUsd, priceCatalog), `time_span` (span, edge, phase, activity,
  waitReason), `intervention` (class, count, optional note), `spec_run` (cut, edge),
  `delivery_cut` (delivery, link, cut), `amendment` (cut, subject, class, optional note) and
  `gap` (dimension, reason, records) keep the version 1 payloads, context and note policy.
  The platform's version 1 landing remains readable without the additional Git binding.
  It cannot supply that binding for comparison.

### Codex subagent activity

One collection joins the selected rollouts across folders. Only files that pass the reader's
checks contribute markers or links. The same checks apply to the joined events. A child's
session metadata identifies its parent through `source.subagent.thread_spawn.parent_thread_id`
or `parent_thread_id`. Both must agree when present. A lone string field `other` under
`source.subagent` names a task of the client itself, such as its reviewer of permissions. Only
`parent_thread_id` then names the thread it works for. The thread under review repeats that
reviewer's answers as `raw_response_completed` events with a `guardian` member. An answer that a
rollout of one of its own reviewers records, by the same `response_id`, counts there. Any other one is a
`usage` gap of the thread under review, because its tokens stand only in the copy. Read only `SubAgentActivity` items in the parent's
`item_completed` events. Check member names down to the item and the spawn record. Exclude
inherited ordinals and markers from a fork's previous thread. Keep turn and usage readings
independent of this projection.

Pair one `started` marker with one distinct `completed` marker for the same child in the same
parent thread and turn. Order markers by their UTC timestamps across all files. A marker
before that child's start in the same turn contradicts the pair. A sibling's marker anywhere
in the interval, including either endpoint, makes the span ambiguous. An interaction in a
later turn does not start another span. Neither interruption, turn end nor end of file supplies
a missing completion. For missing, ambiguous or invalid evidence, the child's pseudonym and
the reason identify one time gap even if only the link is known.

Both version 2 `time_span` events carry the parent's session pseudonym, client `codex`, the
marker file's client version when available, phase `subagent`, activity `work` and a null
wait reason. Repeated copies count once and carry a null client version if the copies disagree
on it. The parent and child thread pseudonyms identify the span. The edge distinguishes the
two event IDs. These observations create no delivery window and imply no session shutdown.

### Antigravity observations

A conversation that left a [mark](client-hooks.md#marks-of-the-commands) in this project is read by
itself, from the `brain` folder of the Antigravity app or its command line. The collector compares only
the names of the other folders. `temrax observe --antigravity-conversation <folder>` adds one that left
none. Give the absolute conversation folder ending in `brain/<conversation-id>`. The host can supply
the same folders as a path list in the observation namespace's `ANTIGRAVITY_CONVERSATIONS` variable.
Without a mark its usage belongs to no outcome. The collector opens only
`.system_generated/logs/transcript.jsonl` in each folder. It installs no hook and follows no
references to children.

The `antigravity-transcript` adapter accepts a `USER_INPUT` step from `USER_EXPLICIT` in status `DONE`
with an exact nonnegative safe integer `step_index` and a valid UTC `created_at`. It discards
content and attachment metadata. A malformed input or an unexpected member gives a gap.
The report masks unknown names.

Each `PLANNER_RESPONSE` gives one `usage` at its `created_at`, once per `step_index`. Its
`input_tokens` leave cached input out, so `cache_read_tokens` are added. The effort stands behind the
model's name, as in `gemini-4-neon-high`. A response without counts, with an unknown member or with
two different readings of one step is a `usage` gap. A `CHECKPOINT` has counts and no model, so its
cost is a gap (`cost/missing_cost`). How the client was signed in is not recorded. A conversation of
a worker that `temrax route` started is left out, because the work result counts it.

Each distinct input gives one version 2 `time_span` start in phase `input` at the recorded
instant. The client is `antigravity` and `clientVersion` is `null`. The conversation ID yields
the session pseudonym. Session and step determine the span and event identity, even for
simultaneous inputs. Disagreeing times for one step in a transcript give a gap. The schema
requires an activity (`work`, with no wait reason). The start has no matching end, work unit
or Git window, so it contributes no elapsed time, waiting time or author cost.

The same steps give the turns, in phase `turn`. A turn starts with a prompt or with a `SYSTEM_MESSAGE`,
which the client writes after a task in the background and when a conversation is opened again. It ends
with the first `PLANNER_RESPONSE` that calls no tool or was cancelled. After an answer the owner was
waited for until the next prompt. A step names only when it began, so the seconds of the last answer
itself are missing. Any other turn ends with its last step before the next start, and nothing says who
waited after it: a closed client leaves no other trace. A step without a readable time is a `time` gap
(`missing_time`), and its turn lasts to the nearest step that has one. A call of
`invoke_subagent` is a `usage` gap (`missing_usage`), because the helper's answers stand in its own
conversation.

### What M2.O5 needs from event schema version 2

The unit of comparison is a landed pull request. A `merge` identifies the landing, a queue
`gate_decision` links it to the reviewed head, and a local `gate_decision` completes the pair.
The journal holds both inputs so a later report can repeat the comparison.

Bind a queue decision only when both queue entry reads identify the same current entry,
pull request and reviewed head. Check the decision digest and subject against the run's
repository, pull request, base B, head H and tree T. The queue group commit Q links to the
landing. Form event IDs from the adapter, stable record digest, kind and place in the record.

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
| `kind`, `payload` | One of the kind strings in this section and the corresponding object                                                                               |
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
these adapters only. Use `"1"` for the local gate and `"queue-run-1"` for the paired queue reading, including all reason lines. A router-only outcome keeps its router context and leaves the five additions null.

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
| `mode`                | `required`, `observing` or `null` when unknown                                |
| `base`, `tree`        | Each a Git object ID or `null` when unreported                                |

A live result requires non-null `base` and `tree` and supplies `timing.endedAt` as `occurredAt`.
It carries the reported mode except when an observing source reports a boolean `gateValid`.
In that case preserve the version 1 gate value and outcome ID and write `mode: null`. An event
with `mode: observing` still requires `gateValid: null`. Only `true` can satisfy the default predicate.
The older `recorded-1` format keeps its existing status and completeness mapping, uses
`base_sha` and `tree` where present and of the candidate's width and has no mode or end time.
Check for a missing candidate before delivery attribution. Its gap stays at `candidate` even
when the delivery is also missing. A reread keeps the original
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

Use `compareGateDecisions(journalLines, stream, delivery)` on the chain-checked journal. A version 1 platform landing for the same delivery and commit adds no second landing. An unmatched version 1 landing leaves the comparison unknown.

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

## Reporting an operation with `temrax observe emit`

When an operation has no result file, its caller can record one fact at the point it occurs
(REQ-OBS-002, REQ-OBS-011, REQ-SPEC-013). These examples use the host's configured inbox.

```text
temrax observe emit --kind intervention --delivery TOY.1 --class correction --count 2
temrax observe emit --kind delivery_cut --delivery TOY.1 --cut plan-3
temrax observe emit --kind spec_run --cut plan-3 --run draft-1 --edge start
temrax observe emit --kind time_span --cut plan-3 --role architect --phase planning --span p1 --edge start
temrax observe emit --kind amendment --cut plan-3 --subject late_question --class avoidable
```

The command reads the same `--repository`, `--main`, `--config-dir`, `--root` and `--stream` as collection.
The repository can come from `TEMRAX_OBS_REPOSITORY`, the root from the configured namespace's
`ROOT` variable. The root must be outside all checkouts. The CLI reads settings from
the selected Git commit unless given an explicit configuration directory. The default is the
remembered default branch from delivery when that ref resolves in Git, otherwise
`refs/remotes/origin/main` when it resolves, or the branch that `refs/remotes/origin/HEAD` names
when `refs/remotes/origin/main` is absent. It samples the clock once and writes one event through the
filtered inbox without taking the journal lock, reading client files or running collection.
The next ordinary collection
appends the event and reports it. Only the collector writes the journal.

The `observe-emit` adapter reads format `1` (the default for `--format-version`). Its input is the
operation's arguments in a fixed order, with a UTC occurrence time (`--at`, defaulting to the
sampled time). The caller may give a run identifier with `--run`. The CLI supplies the assignment
roles from the effective project configuration alongside the observation context. The adapter
has no clock, environment, file or repository lookup. The event ID hashes the adapter name,
kind, occurrence time, attribution and payload. Both the hash and `occurredAt` use UTC with
three fractional digits and any further significant digits through nanoseconds. Replaying
`08:00:00Z` as `08:00:00.000Z` on the same date thus records a single occurrence. Use distinct
run or span identifiers for concurrent work. To close a span, repeat its attribution, phase,
span and wait reason with `--edge end`.

| `--kind`       | Fields in addition to the common options                                                                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `intervention` | `--delivery`, `--class` and a positive decimal `--count`. Classes are `approval`, `clarification`, `correction`, `scope_change`, `unblock`, `stop` and `unknown`.                                                                                                            |
| `amendment`    | `--cut`, optional `--delivery`, `--subject` (`amendment` by default, or `late_question`) and `--class` (`avoidable`, `unavoidable` or `unknown`). Report once per triggering record.                                                                                         |
| `delivery_cut` | `--delivery` and exactly one of `--cut <id>` and `--no-spec`. Only the latter records `no_spec`.                                                                                                                                                                             |
| `spec_run`     | `--cut` and `--edge start` or `--edge end`. Use the same run ID at both ends.                                                                                                                                                                                                |
| `time_span`    | `--delivery` or `--cut` or both, `--role`, `--phase`, `--span` and `--edge start` or `--edge end`. Give the same span ID at both ends. A `--wait-reason` (`owner`, `review`, `ci`, `slot`, `host`, `capacity` or `unknown`) marks waiting. Otherwise the span measures work. |

Both span options use closed, case-sensitive lists.

- `--phase` accepts `delivery`, `review`, `qa`, `verification`, `gate`, `owner`, `ci`, `queue`,
  `planning`, `spec`, `define`, `ship`, `claim`, `build`, `visual_acceptance` and `merge`.
- `--role` accepts `owner`, `approver`, `architect`, `author`, `implementer`, `reviewer`, `qa`
  and the exact `role` values in `router.assignments` that fit the event schema's key pattern.

The emitter and the collector both check these lists for `observe-emit` spans. A misspelling
in a command or an inbox record produces an `invalid_record` gap. It cannot add a phase or
role to the totals. Other adapters retain their own vocabularies.

The command also accepts [marks and declared sizes](process-comparisons.md) for report
version 3. Use `--kind mark --name <identifier>` or `--kind size --delivery <id> --size S|M|L`.
Both take the occurrence time and stream options and refuse `--run`. Each records one
unbound interval start with its own source. Neither adds a delivery operation.

The command accepts no note, prompt, answer, session
or arbitrary event JSON. The existing event reader checks the projected version 1 event.
An invalid record or unsupported operation format yields one source gap (`invalid_record` or
`unknown_format_version`) in place of a measurement. A malformed command line, an unavailable
destination or a refused record gives a reason on standard error without repeating input.
Every path exits 0, including an inbox write failure (claim 7).

In the report, `coverage.operations` lists the kinds observed per delivery. For a run or span
it lists each observed edge separately, for example `spec_run.start`. Presence alone cannot
prove that the edges pair. An operation naming only a cut is visible through an unambiguous link
to that cut. The cut's totals are counted once. Missing intervention counts and missing origin
stay `unknown`, including on a delivery that ended before merge. A gap cannot supply a count, an
edge or an origin. A total outside the exact integer range stays unknown. Parallel work can
exceed the delivery window, in which case the report retains seconds and leaves the share unknown.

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

The pinned router reads the configuration at the review base. See
[self-hosting](../delivery/self-hosting.md#the-observer-in-own-use).
`observationSettings` supplies the version 2 observation defaults for a version 1
project without changing its effective configuration.

## Interfaces in `core` and the namespace

`@temrax/core/observation`, types and one pure function, dependency row 2 only, so adapters (row 3)
and the observer (row 10) both import it and never each other:

- `TelemetrySource`: `adapter`, `adapterVersion` and a `reading`, returning candidate events
  that the caller validates with `readObserverEvent`:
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

## Pull request facts from GitHub

`temrax observe --github-repository owner/name` opts into one read of the latest registered
merge on the selected main line. The observation namespace variable `GITHUB_REPOSITORY` has the
same effect when the option is absent. Use `--github-pull-request <number>` to collect an older
landing. This bounds the work of the detached collection independently of repository age. With
no repository name the source is off. Local Git still supplies the delivery, pull request number
and landed commit for the predicate. Platform time can differ from the commit's committer time.

The CLI supplies the existing GitHub runner (`gh`, or the absolute path in `--gh`). A fixed
[GraphQL query](https://docs.github.com/en/graphql/reference/pulls) reads creation, draft state,
head, merge time and commit, and just the ready, draft and merge queue transitions. The repository,
number and landed commit must match. The Actions adapter reads
[workflow runs](https://docs.github.com/en/rest/actions/workflow-runs) by GET at the final pull
request head and, for a queued landing, the group commit that landed. Each list must fit one
page. Earlier heads and discarded group commits have no run coverage here. Queue removals are
visible even when their group commit is unknown. For each completed run one more GET reads the jobs
of its last attempt.

The `github-pull` adapter reads a version 1 projection in memory. It emits these schema 1 events
for the delivery, without a session, so none of these spans attributes client usage.

- A `merge` at the platform merge time, and paired `time_span` edges for `opened_to_merge` and
  `ready_to_merge`. These elapsed intervals overlap. Neither is a worktree window or an estimate
  of owner wait. The last ready transition after any return to draft starts the latter interval.
  Without that transition, or for a draft at merge, it is unknown. The opening time cannot
  substitute for readiness.
- Each queue entry lasts until its removal or the merge (phase `queue`). The span distinguishes
  a drop from a landing. GitHub also closes the entry that lands, with the reason `merged`. That is
  no drop. Parallel workflow attempts retain their individual durations.
- A completed pull request or group run starts at `run_started_at`. Only an explicit completion
  time closes a measured `ci` span: `completed_at` when the listing supplies it, else the end of the
  last job that was not skipped. The listing itself supplies only `updated_at`, which can change
  after completion. It stays the estimate when the jobs give no complete answer on one page. Schema 1 uses a separate phase,
  `ci_estimated`, to keep this useful estimate visible on both edges and in the report without
  adding it to measured CI seconds or waiting time. The CI wait counts overlapping queue
  stays and measured runs once. A future schema 2 estimate flag could replace this phase.
- A run that names another pull request leaves its own gap. After the merge GitHub names none. Such
  a run at the final head counts when it started between the opening and the merge. Other bound runs in
  the same listing still count. An invalid repository name gives `source_refused` before a call.
- An absent time or empty run listing leaves a `missing_time` gap. An invalid or incomplete
  answer or an unknown projection version is a source gap. A failed call, including missing
  authentication or network, ends the read with one `missing_source` gap. The local collection
  and its exit are unchanged.

Only the repository and number and the platform's own commit IDs parameterize the reads.
No journal content, delivery label, host path or free text goes to GitHub. No platform text,
actor or response body is stored. The reader needs only a runner and an explicit target. The
decoder takes bytes, attribution, stream and observation time, with no host lookups. Stable
event IDs derive from the landing and the fact (including run ID and attempt), independent of
list order, read time and version attributes. The run ID is pseudonymised with an unsalted hash
and can be recovered by testing candidate IDs. A server can supply the same inputs. The observer
receives ordinary events through its inbox and has no network dependency.

## Delivery process in report version 3

Read the top-level `format` before reading the deliveries. The default
`temrax-observation-report/4` includes both [architect and worker costs](architect-windows.md)
and [review and queue timing](review-queue-time.md). The first validated write of a
review supplies the architect action time. The bound job supplies its duration.
Neither clock prices usage. Both earlier formats omit the new role fields, the
unattributed usage count and the timing section.

Select `--report-version 3` for `temrax-observation-report/3`. Compared with
version 2, it adds `deliveries[].process`, [`processComparisons`](process-comparisons.md)
and Markdown sections for the same measurements (REQ-OBS-003, REQ-OBS-011, REQ-OBS-014,
REQ-OBS-015). For an existing reader use
`temrax observe --report-version 2`. The `temrax-observation-report/2` output retains the
original fields and Markdown without these sections. Both use the same journal, predicate,
coverage and cost figures. The opt-in measurement line stays unchanged.

The process view records only identifiers, fingerprints, counts and durations. A missing
measurement is `null` with its reason in `gaps`. Maps list observed keys only. An absent
key is unknown. A closed zero-length span or a recorded count of zero is evidence of zero.
Replaying uses the same selected journal, usage attribution, Git facts, catalog, observation
time and run facts. Rendering consults neither the working tree nor the original sources.

- **Roles.** Keep distinct combinations of role, client, model and effort from usage and
  the profile actually used in a verdict or role result. The attribution of session usage
  comes from its work window. Match a router result to its assignment by result digest.
  Preserve switches and missing fields. A role on a span alone proves only that role.
  Do not infer a client from a provider or read a configured model as an observed one.
- **Reviews.** Count recorded assignment rounds by repository, pull request, role and round.
  A router result alone carries no round number. Sum findings of finished reviews once
  per result digest across the router and verdict store. QA, other role calls and blocked
  attempts supply no findings. Disagreement leaves the affected measure unknown.
- **Operations.** Sum reported interventions by class. Count amendments and late questions
  by subject and class only for the delivery they name. A cut-only operation remains in
  the cut report, even if only one delivery currently names that cut.
- **CI time.** In `process`, `ciSeconds` and the `ci` phase measure the union of closed
  `ci` spans on the delivery timeline. These come from platform workflows with an
  explicit completion (`github-pull`), `observe emit` and session spans that name the
  delivery and phase. Pair edges within each source. A second observation of one run
  counts once, as does the overlap of parallel runs. Queue stays contribute to waiting
  only. The existing `time.secondsByPhase` retains the per-span totals for version 2.
  Keep `ci_estimated` separate. With estimates alone `ciSeconds` is `null` and
  `gaps.ciSeconds` is `ci_estimated_only`. With both kinds report the measured union
  and `ci_partly_estimated`. An explicit completion supersedes the same platform
  attempt's estimate for coverage. Incomplete edges give `ci_incomplete` or
  `ci_incomplete_and_estimated`, with a duration only for the closed portion.
- **Time.** Phase and wait totals come from closed spans. Start is the first recorded
  delivery work start, even when its window remains open. The elapsed interval from
  start ends at the single Git merge record's timestamp. A later start leaves it unknown.
  Readiness requires a closed `ready_to_merge` interval with its own platform endpoints.
  Neither opening a pull request nor collecting the journal establishes start or readiness.
  For each elapsed interval also show the duration after subtracting the union of recorded
  owner waits within it. Missing or incomplete owner waits leave that adjustment unknown.
  The [30-minute reference](../architecture/adr/0016-self-hosting-and-stages.md) gives
  a hint only above 1,800 seconds from ready to merge. Use the adjusted interval when
  available and label an elapsed-only comparison explicitly. Git counts cannot establish
  a planning size class. The hint has no effect on a gate or predicate.
- **Git.** The CLI reads the parent tree of the first registered delivery and applies
  first-parent changes through the last registered delivery. A missing parent makes the
  first delivery the baseline. This range includes every candidate for the five places
  before a change or mark. For [process comparisons](process-comparisons.md) the CLI
  also checks native merges and unregistered pull requests in that range and afterwards.
  All reads share five seconds. A timeout or read failure leaves gaps for unavailable
  sizes and process states. Failure after the last delivery preserves the delivery range.
  Version 2 and runs without registered deliveries skip these reads. Size counts changed files
  and added and deleted lines against the first parent, counted from the commits alone
  (never from files in the working tree, nor from its `.gitattributes` with Git 2.41 or newer), with renames counted as deletion
  and addition. Binary changes leave line totals unknown. A single Git landing identifies
  the merge endpoint. With multiple landing commits the endpoint and size stay unknown.
  A shallow boundary without a preceding tree cannot supply size either.
  Process fingerprints use the
  [process state](../../packages/observer/src/process-state.ts) algorithm on the main line
  at work start and on the landed revision. For the start state, two consecutive
  first-parent commits must bracket the start. The first must have landed by then
  and the second afterwards. Match commits to the platform's `merge` events, which
  also record successful queue landings. A committer date cannot establish this order.
  Missing or conflicting evidence at that boundary gives `landing_time_unknown`.
  The fingerprints describe the project on that line.
  They cannot establish the contents of an individual worktree. Keep only commit and
  group identifiers and digests. The CLI groups are `rules` (the start text and hooks),
  `configuration` (the project configuration), `pin` (the pin record) and `tooling`
  (scripts and workflows). A library caller supplies the baseline and last commit IDs
  and the path groups to `readProcessHistory(repository, { base, tip }, groups)`
  and passes the returned revisions as `history` to `analyze`. Missing history leaves a gap.
  No event format changes.

## Threat model and evidence

In scope: an invalid event or configuration accepted; an unknown version accepted or read as zero; a
version-1 configuration refused or changed in meaning; this repository's configuration forced to
version 2; a schema that admits prompts, answers or free text where forbidden; interfaces that let
an adapter import the observer. Out of scope: later packages' content, performance.

Evidence: claim 8 case pairs per boundary (event, journal entry, configuration 2, namespace): invalid
example and unknown version refused, valid twin accepted; version-1 compatibility tests; a second
review over the schema and loader files and a counter-test with an oracle written only from the
requirements and records.
