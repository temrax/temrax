For contributors and integrators reading `@temrax/telemetry` internals. Most users install [`temrax`](../../packages/cli/README.md).

# @temrax/telemetry

Telemetry adapters (REQ-OBS-005, REQ-OBS-018, REQ-CORE-011) behind the `TelemetrySource` interface
of `@temrax/core/observation`. Temrax's own record formats are read `versioned`; the formats of
the clients (Claude Code transcripts, Codex rollouts) are read by `structure`, whatever client
version wrote them. The package depends on `@temrax/schema` and `@temrax/core` only
(dependency table row 3); it never imports the router, the observer or a client, and the router
never knows it. The entry layer reads each record and hands its bytes to an adapter; an adapter
opens no file. `readRecordFile` (below) is the one reader of source files the package offers.

## Reading a record

`readTelemetryRecord(source, record, context, outside?)` returns observer-event lines of schema
version 1, each one valid under `parseObserverEvent`. It implements the caller contract of
`TelemetrySource`. For a `versioned` source:

1. `source.observeVersion(record)` names the format version. A throw (the record is not UTF-8, not
   one JSON object, holds a duplicate or reserved key, is larger than the adapter's bound) gives a
   gap `source`/`invalid_record`. `null` gives a gap `source`/`unknown_format_version` without a
   version; a version that is not exactly one of `source.formatVersions` gives the same gap with the
   version.
2. Only a listed version is decoded. A throwing decoder gives a gap `source`/`invalid_record`.
3. Every returned line must pass `parseObserverEvent` (free text off) and be an event of exactly this
   adapter, adapter version, format version, stream and read time, with the caller's `delivery`,
   `cut`, `run` and `role` unchanged, and the caller's `session` unchanged where the caller named
   one (an adapter adds its record's own session pseudonym only where the caller named none). A line that is not becomes a gap
   `source`/`invalid_record`; the other lines stay.

For a `structure` source (REQ-OBS-018) no version is observed, listed or compared: the client
version is an attribute only, and each event carries the version of the line that wrote it in
`source.formatVersion` (`unversioned` for a line that names none, or names one the event reader
would refuse, by its form or its secret checks). The adapter reads each line by a closed reading of its members; a line outside it is
a counted gap `invalid_record`, never zero. `unknown_format_version` stays for Temrax's own formats.
A throwing decoder gives one gap `source`/`invalid_record` without a version, and step 3 holds
for every line except the version. For each line outside the reading the adapter names the members
that put it there (an empty list for a line inside it), and the reader passes those names, never a
value, to `outside`; a member name of another form than a plain identifier is shown as `(other)`,
and a line or event type, being a value, always is. A record the adapter cannot read as one session
or thread is one gap whose identity is the record with its version members taken out, so a
version-only change keeps its id.

Nothing is read as zero and nothing blocks. The caller's context must itself form a valid event
(for example `session` as a 64-digit hex pseudonym); otherwise the reader throws `TypeError` before
it looks at the record. The adapter gets a frozen copy of that context, and the reader checks the
attribution against its own copy, so a decoder can change neither.

Every line the adapters below build is checked against the observer-event schema before it
leaves `decode`, also when `decode` is called directly: a value the schema refuses (a path in a
model name, free text in a catalogue name) turns that line into a gap `source`/`invalid_record` at
its place. Counts and versions are judged by their exact JSON token, as the schema readers judge
them by exact decimal value: `1.0` is 1, `0.99999999999999999` and `-1e-400` are no integers. Event ids are SHA-256 over the adapter, the record's identity, the kind and
the event's place in the record, so a record read again keeps its ids: the identity is the SHA-256
of a whole file (router and verify results, hook records) or the session pseudonym of a growing
file (transcripts, rollouts), whose places are message ids, line numbers and turn ids. Router and
verify results have no time, so their `occurredAt` is `null`; the other sources give the time of
the line or hook. Every adapter sets `context.client` to its own client. Client identifiers leave an
adapter only as SHA-256 pseudonyms (`SHA-256(namespace \n id …)`).

Token counts use the provider-neutral form of `@temrax/pricing`: `input` counts every prompt token,
cache reads and writes included; `output` includes reasoning; `cachedInput`, `cacheWrite` and
`reasoning` are parts of those totals. A count a source does not report is `null`.

## `routerResultSource`

Adapter `router-result` version 3 reads `result.json` up to 1 MiB through
`parseResult` from `@temrax/schema`. It accepts result versions 1 and 3.

| Event            | From                                                                                                                                                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review_outcome` | operation, status; for a finished review the verdict line (`approve`, `request_changes`) and finding counts, otherwise `null`; `result` is the record's SHA-256                                                                                               |
| `usage`          | per attempt with usage: provider from the channel, model, billing, `input` and `output` totals, cached input in version 3, other parts unknown                                                                                                                |
| `cost`           | per attempt and known amount: `api_equivalent` with the attempt's price catalogue, `amount_paid` without one                                                                                                                                                  |
| `gap`            | per attempt without usage `usage`/`missing_usage`; per attempt without any amount `cost`/`missing_price` when it has no catalogue, else `cost`/`missing_cost`; per attempt with an API equivalent but no amount paid `cost`/`missing_cost`, at the same place |

Version 3 uses provider `google` and API billing. Usage events keep the measured counts.
For a partial API equivalent the cost gap has the distinct place `attempt-<n>-partial-cost`.
The recorded amount covers the known charges only.

In version 1, `openai-agents-api` and `codex-cli` use `openai`, and `claude-cli` uses `anthropic`. Billing is
set only where result version 1 fixes it: `openai-agents-api` is `api`, `codex-cli` and every attempt
of a `subscription-only` request `subscription`; a `claude-cli` attempt of an `api-first` request is
`null`, because the billing a switch or the caller's own provider chose is not recorded. The job id,
the binding, omissions and cause stay out of the events.

The amount paid of a subscription call is unknown: it may be included in the plan or billed as
extra usage, and nothing in the result says which. Version 2 reads a recorded amount paid of 0 as
unknown wherever the billing is not `api` (a subscription, or a `claude-cli` attempt of unknown
billing), for results written before and after the router recorded it as `null`; a 0 under `api`
billing stays 0. Version 1 published such a 0 as an `amount_paid` cost and gave no gap for an amount
paid missing beside a known API equivalent. A result without `schemaVersion`
(another router's format) is an unknown-version gap.

## `routerProbeGateSource`

Adapter `router-probe-gate` version 1 reads both formats with the same 1 MiB limit.
Result version 3 makes no client probe and yields no probe gap. The router runs its read-profile probe
before the first start of each command-line client in a job; result version 1 has no field for
the probe's cost. The adapter counts the probe gates a result shows (one per command-line channel,
`claude-cli` or `codex-cli`, among its attempts, plus one when the job is blocked with the cause
`probe_failed`, whose client never started) and gives one gap `cost`/`missing_cost` with that
count as `records` (place `probe-gate`); a result without a probe gate gives no event. The cost is
never read as zero, and nothing else of the result is carried.

## `verifyResultSource`

Adapter `verify-result`, version 3, reads formats `1`, `2` and `recorded-1`.

**Format version `1`** is Temrax's own verify result format (`@temrax/schema/verify-result`), the
file `temrax verify run` writes. A record with `schemaVersion` 1 is read with `parseVerifyResult`,
the format's exact reader (bound 64 KiB, closed structure, the reasons that fit the verdict, the
order of the times); anything it refuses (another kind, a missing or extra key, a partial file) is a
gap `source`/`invalid_record`, and another `schemaVersion` an unknown format version. A result
gives one `verification_outcome` at the time the run ended (`timing.endedAt`): the run as
`SHA-256("verify-run\n" + run)` (the result's run is already a pseudonym), `status` the verdict,
`complete` whether the run was bound to its approved plan (`plan.bound`), `gateValid` and the
candidate. Journal version 2 also carries the base, tree and mode.

**Format version `2`** holds only a blocked checkout. Its outcome uses journal version 1,
which accepts the source version `2` and carries the run, status, completion flag, gate
value, candidate and end time. The frozen journal version 2 permits only sources `1` and
`recorded-1` for this event. The timing adapter keeps both time edges.

**Format version `recorded-1`** is the recorded verify-result format, the verifier-neutral core of
the record a verify wrote before Temrax's own verification existed. It has no version field and is
known by exactly these nine scalar keys, each checked; a record with another key set is an unknown
format, and one with `schemaVersion` is read as that version of the verify result format. A record that also
carries the producing verifier's own plan, step list, test selection, window or working state is
such another format: that content belongs to the verifier and is not read at all. Bound 1 MiB.

| Key                | Shape                                            | Read                                                      |
| ------------------ | ------------------------------------------------ | --------------------------------------------------------- |
| `main`             | boolean                                          | no                                                        |
| `run`              | text, 1 to 256 characters, no control character  | as `SHA-256("verify-run\n" + run)` only                   |
| `verdict`          | `GREEN`, `RED` or `UNKNOWN`                      | status `passed`, `failed`, `blocked`                      |
| `gate`             | boolean or `null`                                | `gateValid`                                               |
| `seconds`          | count or `null`                                  | no                                                        |
| `base_count`       | count or `null`                                  | `complete` is whether it is present (verify ran its plan) |
| `candidate`        | commit (40 or 64 lowercase hex digits) or `null` | `candidate`                                               |
| `tree`, `base_sha` | commit or `null`                                 | no                                                        |

A record whose `candidate` is `null` gives a gap `attribution`/`missing_source` and no outcome. A
record with a key of the wrong shape is refused as a whole.

## Tests

`test/fixtures` holds one hand-built recorded example per source (the probe-gate source reads the
router result's); the tests derive every invalid,
unknown-version and outside-the-reading twin from them at run time (claim 8), check that an unknown
version of an own format, a client line outside its reading and a model without usage are gaps and
never zero (claim 13), that the same client lines under another client version or none give the
same events apart from the version attribute, that no source names a client version (a search test
over the telemetry and observer sources and the observe command), that no content, path or raw id leaves an
adapter, and that loading the package reaches only `schema` and `core`.

## `claudeTranscriptSource`

Adapter `claude-transcript`, version 1, read by structure: a Claude Code session transcript, one
JSON object per line. The client writes no format version into a transcript; each line carries the
version of the client that wrote it, and that version is the attribute of the events read from the
line: a message's `usage` (or its own gap) carries the version of its first copy, so a transcript
read again after it grew under a newer client gives byte-equal events for its earlier messages. A
gap that stands for several lines carries no version. Bound 8 MiB for a line, none for the file. Unreadable lines and a last line still being written (no line feed) are a counted gap
`source`/`invalid_record`; two session ids in one file refuse the record.

Read are the session id (as `SHA-256("claude-session\n" + id)`) and, per assistant message, its id,
time, model and usage. The reading is closed: an assistant line, its message and its usage may carry only the members the reading names (an unknown member in the line or message refuses its message, a counted `usage`/`invalid_record`, and so does one in the usage); iterations must add up to the message. The members `toolLimits` (a list of tool names), `attributionPlugin`, `closesQuietTurn`, `isApiErrorMessage` and `message.safeguard_results` were added after a check on recorded lines that none of them carries a count; they are read only while they hold no number at any depth, and one that does puts its line outside the reading. A message is written once per content block with the same usage, so there
is one `usage` per message id; all copies are judged together: one usage when every copy is a readable copy (every member read from it valid, its time included) of the same exact text (tokens as written), whatever client version wrote each copy; any other mix (a refused copy, a copy that differs in any token) is a counted `usage`/`invalid_record`, never one of its copies. An assistant line that names no message id is counted on its own. Tokens in
the neutral form: `input` = input + cache creation + cache read, `cachedInput` = cache read,
`cacheWrite` = cache creation, `output`, `reasoning` = the thinking count when it lies within the
output. A message without usage is a gap `usage`/`missing_usage`; an unreadable counter or an
iteration naming another model (advisor usage that the message's counters do not prove) is a gap
`usage`/`invalid_record`. Billing is `null`. Transcripts give no time span: a live file has no
stable end. Prompts, answers, thinking, tool calls and results, paths and branches are not read.

## `codexRolloutSource`

Adapter `codex-rollout`, version 1, read by structure: a Codex rollout, one JSON object per line;
the first line is the session start and names the client version, which is the attribute of every
event read from the rollout (`unversioned` when it names none). Bound 8 MiB for a line, none for the file.
Read are the thread id (as `SHA-256("codex-thread\n" + id)`), the model of each turn, the cumulative
token totals and the turn start and end. The lines read (session start, turn context, token counts, turn start and end) are read closed: only the members the reading names; lines not read (messages, tool calls) are not judged by their members. The members `agent_nickname`, `agent_path` and `forked_from_id` of the session start, `active_permission_profile` of a turn context, the times `started_at`, `completed_at` and `duration_ms` of a turn abort, and the line type `inter_agent_communication_metadata` were added after a check on recorded lines that none of them carries a count. The added members other than the turn times are read only while they hold no number at any depth; the inter-agent line keeps the chain of totals only in its measured shape (one flag, no number). The event types `item_completed` (the token count of one item's content, no usage total) and `thread_settings_applied` carry no usage total and are not read; an event of any other type breaks the chain. A line outside the reading is named by its unknown members, or as `type.(other)` or `event_msg.(other)` for a line or event of a type not known to be free of counts. A gap that stands for several lines carries no version.

- `usage` per response: the difference of consecutive totals (`total_token_usage` of `token_count`
  events), in the neutral form (`input` includes cached input, `output` includes reasoning, which
  the format must state). A total equal to the previous one adds nothing. The first total counts
  only when it equals its last response; otherwise (a resumed or forked thread) it is a gap
  `usage`/`missing_usage`. A decreasing or unreadable total, or a response before any model, is a
  gap `usage`/`invalid_record`; usage is only ever the difference between two accepted totals in a row: any token count that is not accepted (unreadable, without `info`, an unknown member, parts beyond their totals, a decrease, a difference whose parts do not fit) breaks the chain, and so does every line not known to carry no count (an unreadable line, a line of an unknown type, an event whose payload or type cannot be read), and the next accepted total only starts a new one, as a gap `usage`/`missing_usage`, so no response is counted twice or at a later time. Per-response records are covered by the next total and not counted beside it; those after the last total are covered by none (a gap `usage`/`missing_usage`); a rollout
  with only those is a gap `usage`/`missing_usage`.
- `time_span` per turn: `start` at the turn's start, `end` at its completion or abort, span
  `SHA-256("codex-turn\n" + thread + "\n" + turn)`, phase `turn`; a turn without id is a gap
  `time`/`missing_time`.

In every counter set and difference the parts lie within their totals: cached input and cache writes within the input, reasoning within the output (`total_tokens` is not relied on). A turn context that cannot be read leaves no model, so later usage is a gap and never takes a stale model. Messages, reasoning, tool calls and results, and paths are not read. The work unit comes from the
caller's context, never from the rollout.

## `projectClaudeHookInput` and `claudeHookSource`

`projectClaudeHookInput(input, at)` turns the input a Claude Code hook receives into a Temrax hook
record, or `null` for an event that marks no time. It is the privacy boundary of the hook source:
it reads the event name, the session id and, for subagent events, the agent id, and writes
`{schemaVersion: 1, event, at, session, agent}` with SHA-256 pseudonyms (`session` as the transcript
source names it, `agent` as `SHA-256("claude-agent\n" + session + "\n" + agent)`); prompts, tool
input and output, messages and paths in the input are never read. `at` is the time the hook fired.

Adapter `claude-hook`, version 1, format version `1`, reads exactly those five keys (bound 4 KiB)
into one `time_span` edge at `at`:

| Event                           | Span                                                      | Phase      |
| ------------------------------- | --------------------------------------------------------- | ---------- |
| `SessionStart`, `SessionEnd`    | the session pseudonym                                     | `session`  |
| `UserPromptSubmit`, `Stop`      | `SHA-256("claude-turn\n" + session)`; edges pair in order | `turn`     |
| `SubagentStart`, `SubagentStop` | the agent pseudonym                                       | `subagent` |

## `readRecordFile`

`readRecordFile(root, file, maximumBytes)` reads one source file only from inside the declared
source location: the operating system resolves the root and the file with their links, and the file
must lie below the root, be a regular file with one name (no symbolic or hard link to a file
elsewhere) and stay within the bound. Anything else is a `TelemetryRecordRefusal`, which the caller
reports as a gap.

## `attributeUsage`

`attributeUsage(journalLines)` reads journal lines through `parseJournalEntry` only and attributes
each `usage` event that names a session but no part of a work unit (no `delivery`, `cut`, `role` or `run`) to the work unit (`delivery`, `cut`, `role`,
`run`) of the one window of that session that holds its time (REQ-SPEC-013). Windows are the time
spans of the session: edges pair by session and span first, an end closes its span's window even when it names no or another work unit, and only a window whose start names a work unit attributes, with that unit; a window without its end stays open. A usage
without time or without a holding window is `unattributed`, one held by windows of different work
units `ambiguous`; refused lines are counted. Nothing is guessed.
