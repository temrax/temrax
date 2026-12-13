# Team observation

A team can measure one delivery across several accounts without sharing the local
journal. The collector writes a second, restricted journal in the observation
repository and reads the team refs available there. It never pushes, fetches or
posts journal data. The opt-in measurement line stays unchanged and carries no
accounts ([REQ-OBS-006, REQ-OBS-007 and REQ-OBS-010](../requirements/obs.md),
[ADR-0009](../architecture/adr/0009-security-and-trust-boundaries.md), decision 9,
[ADR-0013](../architecture/adr/0013-fail-open-observer.md), decisions 8–12).

[Review and queue time](review-queue-time.md) adds version 2 timing entries to
the same chain. The version 2 team report adds these intervals and totals to
the cost report. Both readers still accept version 1.

## One writer identity per ref

The protected project's `operation.mode` selects team observation. The
[operating preset](operating-presets.md) still lets the project choose `file` or
`git-ref` for its private journal. Both lead to the same restricted team write.
Single-user collection keeps its existing destinations, formats and reports and
does no account lookup.

Only people write team observations in version 1. The private envelope, team
ref and team report row all name a person. An [app review](bot-accounts.md)
counts through its bound verdict. The person's journal records the measured
work, including usage from router results. The app needs no journal of its own.

Use the acting [VCS adapter](team-accounts.md) at collection. Only a successful
`currentAccount()` can identify the writer. Keep its spelling in `context.account`.
For comparison and ref construction fold ASCII letters to lowercase. Require a
whole match of `[A-Za-z0-9][A-Za-z0-9._-]{0,99}` before folding, reject `..` anywhere
and a final `.` or `.lock` after folding. Check the resulting ref with Git's ref
rules. Never trim, escape or replace offending characters.

`refs/temrax/<namespace>/<stream>/team/person-<folded-account>` uses the declared
stream prefix. The constant prefix keeps device names out of the final path
component. Operational and evaluation collections have separate histories.
Neither can append to the local `journal` ref through this path.

For [REQ-TEAM-004](../requirements/team.md), `observer-event-v4.schema.json`
defines the local team event with exactly `schemaVersion` (4), `context`
(only `account`) and `observation` (one exact v1, v2 or v3 event). Its journal
entry uses the matching v4 wrapper from the same file. This preserves each
[original reading](observation-contracts.md) and its event ID. Validate both
layers before analysis. Keep earlier bytes intact. Never assign an old entry,
another account's pending work or a caller-supplied account to the current login.
Keep pending input separate by account. If identity or ownership is uncertain,
report an attribution gap and skip that write. Reading other refs can continue.
The account identifies the collecting credential. A local ref cannot prove who
controlled it.

The command uses the local adapter by default. For GitHub select
`--vcs github --gh <path>` on `observe` and `observe emit`. The optional GitHub
pull source remains independent. The private stream stores its pending input
and journal under `private/person-<folded-account>/`. Unbound background markers
stay in staging and count as a gap. A missing account prevents a local collection
but still permits a read-only team report. The command returns `teamReport` and
`teamReportJson` alongside the private report paths when both reports exist.

## What reaches a team ref

Run attribution, pricing and evidence binding locally. The inputs include model
names and repository bindings that are needed only there. Produce fresh numeric
measurements and predicate facts. No local event or journal line is a valid
team record. The independent `observer-team-ref-v1.schema.json` has the following
complete field list. All fields are required. Every object is closed.

<!-- prettier-ignore -->
| Object | Members and values |
| --- | --- |
| Entry | `schemaVersion` (1), `sequence`, `recordedAt`, `previous`, `event` |
| Event | `eventId` (digest), `stream` (`operational` or `evaluation`), `occurredAt` (UTC or null), `kind` (one payload row below), `context`, `payload` |
| Context | `account` as above, `delivery`, `role`, `client`, `session` (each of the latter four a pseudonym or null) |
| `usage` payload | `tokens`, `method` (`exact`, `interval`, `upper` or null), `minNano`, `maxNano`, `superseded` (boolean) |
| Tokens | `input`, `cachedInput`, `cacheWrite`, `output`, `reasoning` (counts or null, at least one count) |
| `time_span` payload | `span`, `phase` (pseudonyms), `edge` (`start` or `end`), `activity`, `waitReason` (the v2 span combinations) |
| `review_outcome` payload | `origin` (`router` or `store`), `result` (digest), `assignment` (pseudonym or null), `round` (positive count or null), `approved` (boolean) |
| `verification_outcome` payload | `status` (`passed`, `failed` or `blocked`), `complete` (boolean), `gateValid` (boolean or null) |
| `gap` payload | `dimension`, `reason`, `records` (the v2 gap enums and positive count) |

Use the existing UTC, count and lowercase SHA-256 forms. Keep the existing
session pseudonym. For other pseudonyms hash the UTF-8 encoding of the compact
JSON array `["team", field, value]` with SHA-256, so the same delivery matches
across accounts. The value for `assignment` is the bound review tuple
(repository, pull request, head, role) as one value. Only store reviews carry
an assignment and round. Only reviews contribute outcomes. Compute `approved`
from a finished approval with no blocker or major. Derive `eventId` from the
stable source event identity and fact kind, independent of account, collection
time and versions. A pseudonym supports matching and can be guessed for a small
set of inputs.

Amounts are API-equivalent nano-USD as canonical unsigned decimal strings or null.
Exact bounds agree, interval bounds are ordered, and an upper bound has no lower
bound. An unpriced usage has null method and bounds and a cost gap. A superseded
usage likewise has no amount and is excluded. Never add a paid amount to the API
equivalent.

Check the whole candidate **before** any filtering that could drop a field and
again at append, before writing a Git object. Apply the exact JSON, size,
duplicate-key, secret and semantic checks of the observation contracts. Refuse
the entire event on any extra member, even nested or null, or unsupported kind.
Never salvage it by deleting fields. This includes notes even with free text
enabled, titles, paths, prompts, answers, repository names, raw session IDs and
diagnostics. Record only a new `source/invalid_record` gap with a stable digest,
count and safe context. Unknown record versions give `source/unknown_format_version`.
Client versions never decide acceptance or identity.

Reuse the Git destination's fixed invented identity, constant message, sole
`entries.jsonl` blob, linear history and compare-and-swap append. Chain each
ref independently from sequence zero and null predecessor, then increment by
one and hash the previous exact line. Never extend a malformed history or link
to a private journal commit. A conflict leaves the batch retryable from
the private journal. Replaying identical facts adds nothing. When later evidence
resolves attribution or supersedes a priced attempt, append the revised fact
under the same ID. Only a missing delivery becoming known or a usage becoming
superseded can revise a fact. Other changes are conflicts. Keep every prior entry.

## Cost per checked delivery

Enumerate every local ref under the exact stream's team prefix. Check the name,
direct commit tip, history, chain and closed records on read. Match stream and
folded account to the ref. Exclude invalid input and stop at a broken chain.
Report a gap for each failure and continue with independent refs. Include the
acting person and people known from bound team records even if their refs
are missing, empty or unreadable. Exclude only exact app logins from this
lookup. A malformed login leaves a gap. The available accounts cannot establish a
complete platform roster. A failed listing leaves team coverage unknown.

Use the last valid revision of each fact in its chain. Count identical shared
evidence once across refs, ignoring the collecting account and entry metadata.
Exclude conflicts and disclose a gap. A usage claimed by two accounts contributes
to neither person nor the team until ownership is known. Apply the configured
[delivery predicate](observation-contracts.md#what-the-journal-can-answer) once
to the union of review and verification facts and local main-line landings,
matching delivery pseudonyms. Keep the existing review ordering, result
deduplication and verification cutoff. Missing or ambiguous evidence cannot
establish a checked delivery. Never use ref order or collection time to decide it.

For each account sum its attributed valuations on checked deliveries and divide
by the number of distinct such deliveries with a valued contribution from that
account. For the team sum the contributions and divide by the size of the union
of those delivery sets. Use the existing response and attempt selection, including
work coverage, before summing. Keep unattributed usage separate. Round bounds
outward as in `costPerCheckedDelivery`.

For example, one account contributes USD 2 and USD 4 to two checked deliveries.
Another contributes USD 5 to the first. Their figures are USD 6 / 2 and USD 5 / 1.
The team sees USD 11 / 2, or USD 5.50 per checked delivery.

In team mode write a local companion to the existing report in Markdown and
JSON (`observer-team-report-v1.schema.json`). Show the stream, observation time,
team figure, account rows and gaps. Each figure shows coverage, total, distinct
delivery count and per-delivery bounds. Mark incomplete figures `partial` and
unavailable ones `unknown` with null amounts. Only a measured zero counts as zero.
A missing person leaves any measured team subtotal partial. Observation failures never
change routing, verification evidence or the gate.
