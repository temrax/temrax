# @temrax/telemetry

Versioned telemetry adapters (REQ-OBS-005, REQ-CORE-011) behind the `TelemetrySource` interface of
`@temrax/core/observation`. The package depends on `@temrax/schema` and `@temrax/core` only
(dependency table row 3); it never imports the router, the observer or a client, and the router
never knows it. The entry layer reads each record and hands its bytes to an adapter; an adapter
opens no file.

## Reading a record

`readTelemetryRecord(source, record, context)` returns observer-event lines of schema version 1,
each one valid under `parseObserverEvent`. It implements the caller contract of `TelemetrySource`:

1. `source.observeVersion(record)` names the format version. A throw (the record is not UTF-8, not
   one JSON object, holds a duplicate or reserved key, is larger than the adapter's bound) gives a
   gap `source`/`invalid_record`. `null` gives a gap `source`/`unknown_format_version` without a
   version; a version that is not exactly one of `source.formatVersions` gives the same gap with the
   version.
2. Only a listed version is decoded. A throwing decoder gives a gap `source`/`invalid_record`.
3. Every returned line must pass `parseObserverEvent` (free text off) and be an event of exactly this
   adapter, adapter version, format version, stream and read time, with the caller's `delivery`,
   `cut`, `run`, `role` and `session` unchanged. A line that is not becomes a gap
   `source`/`invalid_record`; the other lines stay.

Nothing is read as zero and nothing blocks. The caller's context must itself form a valid event
(for example `session` as a 64-digit hex pseudonym); otherwise the reader throws `TypeError` before
it looks at the record. The adapter gets a frozen copy of that context, and the reader checks the
attribution against its own copy, so a decoder can change neither.

Every line the two adapters below build is checked against the observer-event schema before it
leaves `decode`, also when `decode` is called directly: a value the schema refuses (a path in a
model name, free text in a catalogue name) turns that line into a gap `source`/`invalid_record` at
its place. Counts and versions are judged by their exact JSON token, as the schema readers judge
them by exact decimal value: `1.0` is 1, `0.99999999999999999` and `-1e-400` are no integers. Event ids are SHA-256 over the adapter, the record's SHA-256, the kind and
the event's place in the record, so a record read again keeps its ids. Neither source below has a
time, so `occurredAt` is `null`; both adapters set `context.client` to their own client.

Token counts use the provider-neutral form of `@temrax/pricing`: `input` counts every prompt token,
cache reads and writes included; `output` includes reasoning; `cachedInput`, `cacheWrite` and
`reasoning` are parts of those totals. A count a source does not report is `null`.

## `routerResultSource`

Adapter `router-result`, version 1, format version `1`: the router's `result.json`, read with
`parseResult` of `@temrax/schema` (result schema version 1). Bound 1 MiB.

| Event            | From                                                                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review_outcome` | operation, status; for a finished review the verdict line (`approve`, `request_changes`) and finding counts, otherwise `null`; `result` is the record's SHA-256 |
| `usage`          | per attempt with usage: provider from the channel, model, billing, `input` and `output` totals, the three parts `null`                                          |
| `cost`           | per attempt and known amount: `api_equivalent` with the attempt's price catalogue, `amount_paid` without one                                                    |
| `gap`            | per attempt without usage `usage`/`missing_usage`; per attempt without any amount `cost`/`missing_price` when it has no catalogue, else `cost`/`missing_cost`   |

Providers: `openai-agents-api` and `codex-cli` are `openai`, `claude-cli` is `anthropic`. Billing is
set only where result version 1 fixes it: `openai-agents-api` is `api`, `codex-cli` and every attempt
of a `subscription-only` request `subscription`; a `claude-cli` attempt of an `api-first` request is
`null`, because the billing a switch or the caller's own provider chose is not recorded. The job id,
the binding, omissions, the cause and the effort are not carried. A result without `schemaVersion`
(another router's format) is an unknown-version gap.

## `verifyResultSource`

Adapter `verify-result`, version 1, format version `recorded-1`: the recorded verify-result format,
the record verify wrote before Temrax's own verification exists (live verification is a named gap
of this phase). It has no version field and is known by exactly these 17 keys; a record with
another key set is an unknown format, and one with `schemaVersion` a later format this adapter
version does not decode. Bound 1 MiB.

| Key                  | Shape                                            | Read                                                      |
| -------------------- | ------------------------------------------------ | --------------------------------------------------------- |
| `main`               | boolean                                          | no                                                        |
| `run`                | text, 1 to 256 characters, no control character  | as `SHA-256("verify-run\n" + run)` only                   |
| `scope`              | text                                             | no                                                        |
| `verdict`            | `GREEN`, `RED` or `UNKNOWN`                      | status `passed`, `failed`, `blocked`                      |
| `gate`               | boolean or `null`                                | `gateValid`                                               |
| `seconds`            | count or `null`                                  | no                                                        |
| `base_count`         | count or `null`                                  | `complete` is whether it is present (verify ran its plan) |
| `selection`          | object or `null`, opaque                         | no                                                        |
| `steps`              | array, opaque                                    | no                                                        |
| `window`, `process`  | object or `null`, opaque                         | no                                                        |
| `selected_tests`     | array or `null`, opaque                          | no                                                        |
| `candidate`          | commit (40 or 64 lowercase hex digits) or `null` | `candidate`                                               |
| `tree`, `base_sha`   | commit or `null`                                 | no                                                        |
| `branch`, `delivery` | text or `null`                                   | no                                                        |

The five opaque keys hold the producing verifier's own plan, step list and working state. Their
content belongs to that verifier, so this adapter checks only their JSON type, never reads them and
never carries them: no output value depends on them. A record whose `candidate` is `null` gives a
gap `attribution`/`missing_source` and no outcome. A record with a key of the wrong shape is refused
as a whole.

## Tests

`test/fixtures` holds one hand-built recorded example per source; the tests derive every invalid
and unknown-version twin from them at run time (claim 8), check that an unknown version and a model
without usage are gaps and never zero (claim 13), that no content, path or raw id leaves an
adapter, and that loading the package reaches only `schema` and `core`.
