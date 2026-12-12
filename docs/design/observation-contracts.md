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

The command reads the same `--repository`, `--config-dir`, `--root` and `--stream` as collection.
The repository can come from `TEMRAX_OBS_REPOSITORY`, the root from the configured namespace's
`ROOT` variable. The CLI reads the project configuration and samples the clock once. It writes
one event through the filtered inbox of that stream and returns without taking the journal lock,
reading Git or client files, starting a process or running collection. The next ordinary collection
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

Only these five kinds enter through this command. It accepts no note, prompt, answer, session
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
visible even when their group commit is unknown.

The `github-pull` adapter reads a version 1 projection in memory. It emits these schema 1 events
for the delivery, without a session, so none of these spans attributes client usage.

- A `merge` at the platform merge time, and paired `time_span` edges for `opened_to_merge` and
  `ready_to_merge`. These elapsed intervals overlap. Neither is a worktree window or an estimate
  of owner wait. The last ready transition after any return to draft starts the latter interval.
  Without that transition, or for a draft at merge, it is unknown. The opening time cannot
  substitute for readiness.
- Each queue entry lasts until its removal or the merge (phase `queue`). The span distinguishes
  a drop from a landing. Parallel workflow attempts retain their individual durations.
- A completed pull request or group run starts at `run_started_at`. Only an explicit completion
  time (`completed_at`, when supplied) closes a measured `ci` span. The usual listing supplies
  only `updated_at`, which can change after completion. Schema 1 uses a separate phase,
  `ci_estimated`, to keep this useful estimate visible on both edges and in the report without
  adding it to measured CI seconds or waiting time. The CI wait counts overlapping queue
  stays and measured runs once. A future schema 2 estimate flag could replace this phase.
- A run without a link to the requested pull request leaves its own gap. Other bound runs in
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

## Threat model and evidence

In scope: an invalid event or configuration accepted; an unknown version accepted or read as zero; a
version-1 configuration refused or changed in meaning; this repository's configuration forced to
version 2; a schema that admits prompts, answers or free text where forbidden; interfaces that let
an adapter import the observer. Out of scope: later packages' content, performance.

Evidence: claim 8 case pairs per boundary (event, journal entry, configuration 2, namespace): invalid
example and unknown version refused, valid twin accepted; version-1 compatibility tests; a second
review over the schema and loader files and a counter-test with an oracle written only from the
requirements and records.
