# Observer (P2) acceptance evidence

Phase P2 delivers observation: the observer event and configuration version 2 in `schema`, the
observation seams in `core`, the valuation in `pricing`, the telemetry adapters in
`@temrax/telemetry`, inbox, journal, storage destinations, privacy filter, analysis, predicates and
report in `@temrax/observer`, and the CLI command `observe`. This record collects the P2 evidence at
one evidence commit, for the acceptance of milestone M2.

- **Evidence commit:** `2e18e17`, a commit of [M2.6](https://github.com/temrax/temrax/pull/52)
  that contains `main` at `a6c926c` (M2.5). Its product code equals `a6c926c`; on top it adds the
  claim 7 tests and the router isolation test that judges imports. Later commits of that pull
  request add this record and the package row only. The suite recorded here is the test set of the
  evidence commit.
- **CI at the evidence commit:** CI_RUN, all seven jobs passed.
- **Stage:** the observer is not in Temrax's own use yet; it enters as `observing` after this
  acceptance, with the next pin.
- **Acceptance rule:** every claim P2 owns has its evidence at the stated level and each protective
  claim at least one green case pair; the suite is green; this file names the state, the cases with
  results, durations and open gaps; the environment is named; no model verdict replaces a point.
- **Row rule:** a row is `passed` only when its acceptance is shown completely at the evidence
  commit and no part of its P2 scope is an open gap; otherwise `partial`, with the missing part
  named; `gap` when nothing of it is shown. A row whose release column splits phases is judged on
  its P2 part, which the row names.

## Environment

| Part                                    | Version                                                                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Host                                    | Windows 11, build 10.0.26300, x64                                                                                        |
| Node on the host                        | 24.14.0                                                                                                                  |
| Git on the host                         | 2.50.1.windows.1                                                                                                         |
| Invented Claude CLI of the claim 7 test | a Node script; on Windows started through a small starter the test compiles with the system's .NET Framework C# compiler |
| CI runners                              | CI_RUNNERS                                                                                                               |

The observer reads telemetry formats by exact version. Listed at the evidence commit: Claude Code
transcripts of client versions 2.1.322, 2.1.330, 2.1.332 and 2.1.334; Codex rollouts of
0.171.0-alpha.13.2; router results of schema version 1 (with the probe-gate gap source); the
Temrax hook record version 1; verification results in the recorded format `recorded-1`. Every other
version is a reported gap. The surface is the CLI (`temrax observe`, and `temrax route` for
claim 7).

## Suite

SUITE_TABLE

## Claim 7: observation never blocks or alters evidence

The router has no observer code path: it declares no observer dependency and loads none (see the
isolation test below). Router and observer meet only in the repository (files below
`.temrax/<namespace>/`, refs below `refs/temrax/<namespace>/`, the Git objects behind those refs) and
in the environment (variables with the prefix `TEMRAX_OBS_<NAMESPACE>_`). The router reads Git
through one program that lists the objects of the two named commits and their diff; it lists no
ref. `packages/cli/test/claim-7.test.ts` therefore runs the real router job, `temrax route` through
the real supervisor with an invented Claude CLI and no network, on one repository and one commit
pair while the real observer writes into that namespace.

**States.** Before each job the namespace is put into one state; during every model call of the job
(the profile probe and the review) the invented CLI runs a real observer step (two events emitted
into the inbox and collected into the `file` journal, then the same for the `git-ref` journal), so
the observer writes while the job holds its bound view. The step's outcome is asserted in every
state.

| State                  | Before the job                                                                                                                                                            | Observer step during each model call                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| absent                 | no `.temrax/`, no `refs/temrax/`, no observation variable                                                                                                                 | none                                                                                   |
| healthy                | four entries in each journal (segments, the journal ref and its commits); an observation variable set                                                                     | emit `written`, collect `collected`; both journal tips advance by two entries per call |
| destination unwritable | the stream folder is a file                                                                                                                                               | emit `failed`, collect `failed`                                                        |
| journal corrupt        | a `file` segment missing in the sequence; a `git-ref` journal whose history is not linear; a ref below the namespace holding no object id and one naming a missing object | emit `written`, collect `journal_broken`                                               |
| inbox failing          | the inbox is a file                                                                                                                                                       | emit `failed`, collect `failed`                                                        |
| invalid record         | an inbox record that is not JSON and one of an unknown version                                                                                                            | emit `written`, collect `collected` (both records disclosed as gaps)                   |

**Jobs.** An approving review (exit 0) runs in every state; a review that requests changes (exit 1)
and a job blocked by a failed profile probe (exit 2) run in the absent, healthy and corrupt states.

**Compared.** The exit code, `result.json` as raw bytes, the answer file, the command's summary line
and the review request the invented CLI received. **Normalised:** only the job id (`job` in
`result.json` and in the summary line). The test derives this: two runs in the absent state are
compared first and must differ in `job` and nothing else; the id must occur exactly once in the
result text. Result and answer are written at the same paths in every state, so no path is
normalised. A twin shows the comparison is not blind: a byte of the view hash changed in a result is
a difference.

**View check.** `binding.viewSha256`, `diffSha256`, `requestSha256` and each attempt's
`sentViewSha256` are part of the compared bytes, and the binding is asserted equal on its own: the
router's view of the candidate is the same while the namespace holds journal segments, the journal
ref and its commits, and while they change during the call. The twin: a candidate that commits a
file below the namespace is another candidate with another view hash. The router does not consult
the namespace declaration (gap 2).

**Recorded verification results.** `temrax observe` reads no verification results yet (gap 1). The
recorded example of the `verify-result` source (format `recorded-1`, invented values) is replayed at
library level through the source, the inbox and the collector, for both destinations, in each state:
the recorded files' bytes and their folder listing are unchanged afterwards; emit and collect return
the outcome their state allows (`written` or `failed`; `collected`, `failed` or `journal_broken`)
without throwing; in the healthy state both journals hold the verification outcome with its
candidate.

**Invalid record.** `temrax observe` on an invented project with an inbox record that is not JSON,
an inbox record of an unknown version and a router result that is not JSON exits 0, collects, and
discloses each as a gap with its count (`observer-inbox` `source/invalid_record` 1,
`observer-inbox` `source/unknown_format_version` 1, `router-result` `source/invalid_record` 1); the
delivery and the cost per checked delivery are exactly those of the run without them, and the router
result files are byte-identical before and after. On the router side, the invalid-record state
above gives the same result.

**Isolation test.** `packages/router/test/isolation.test.ts` judged every loaded file URL by the text
`observer` and failed in any folder whose name holds that word. It now judges imports: no specifier
names `@temrax/observer` or `@temrax/telemetry`, and every loaded file lies below the real folder of
the router or of one of its four declared packages. Unit cases accept a folder named `observer` and
refuse a file of the observer or telemetry package and a specifier naming either.

**Mutation probes.** Ten changes, each made on the evidence commit and restored afterwards, and
each failed the tests above: the router refusing a job when the namespace folder exists; the
router's configured route depending on the namespace refs; the Git read listing every ref (the
corrupt state's ref that holds no object id stops it); the invented CLI never running the observer
step; the step emitting nothing; the normaliser also hiding the view hash; the collector not
disclosing a refused inbox record; the telemetry reader leaving a file beside the recorded
verification result; the isolation judgement adding the folder-name check back; the isolation
judgement ignoring specifiers.

## Counter-tests (Gegenprobe)

Each counter-test has expected values written independently of the implementation. All were rerun
at the evidence commit on the host, one file group at a time; the seconds are each group's own run.

| Function or claim                                | Counter-test                                                                                                                                                                              | Expected values                                                                                                                                                                 | Result                                                                                                | Seconds |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------- |
| Observation contracts (schema check, protective) | `core/test/observation-oracle.test.ts`                                                                                                                                                    | 264 rows written from the requirements, records and contract texts without the implementation: 180 events and journal entries, 53 configurations, 17 layer cases, 14 namespaces | 4 of 4 tests, 264 of 264 rows                                                                         | 0.1     |
| Claim 20, privacy filter (protective)            | `observer/test/claim-20-oracle.test.ts`                                                                                                                                                   | 120 cases written from the requirements, records and contract texts, canaries built at run time                                                                                 | 122 of 122 (120 cases, the oracle's format, one run through inbox and collector on both destinations) | 15.2    |
| Claim 20, case pairs                             | `observer/test/claim-20.test.ts`                                                                                                                                                          | refusal cases and permitted twins                                                                                                                                               | 28 of 28                                                                                              | 0.7     |
| Claim 13, valuation                              | `pricing/test/valuation.test.ts`, `pricing/test/requirements.test.ts`                                                                                                                     | hand-calculated token and rate examples                                                                                                                                         | 38 of 38                                                                                              | 0.1     |
| Claim 13, delivery                               | `observer/test/analysis.test.ts`                                                                                                                                                          | a hand-calculated delivery with a failed round, coverage, interventions and shares                                                                                              | 8 of 8                                                                                                | 0.2     |
| Telemetry privacy                                | `telemetry/test/privacy.test.ts`                                                                                                                                                          | the recorded examples with invented values; no prompt, path or raw identifier may pass                                                                                          | 5 of 5                                                                                                | 0.1     |
| Telemetry gaps and claim 8                       | `telemetry/test/read.test.ts`, `router-result.test.ts`, `verify-result.test.ts`, `claude-transcript.test.ts`, `codex-rollout.test.ts`, `claude-hook.test.ts`, `router-probe-gate.test.ts` | invalid and unknown-version twins derived at run time from the recorded examples                                                                                                | 59 of 59                                                                                              | 0.2     |
| Data release (router, unchanged)                 | `router/test/claim-5-gegenprobe.test.ts`                                                                                                                                                  | the hand-written oracle of the router record                                                                                                                                    | 19 of 19                                                                                              | 3.0     |
| Billing and fallback (router, unchanged)         | `router/test/claim-19-oracle.test.ts`                                                                                                                                                     | 123 independently written rows                                                                                                                                                  | 123 of 123                                                                                            | 0.2     |

The router's claim tests passed unchanged at the same commit: claim 5 66 of 66, claim 19 29 of 29,
as at `pin-3`. The new tests of this record: claim 7 3 of 3 (44.6 s), the isolation test 2 of 2.

## Phase evidence

- **A report from a recorded journal:** `packages/observer/test/fixtures/recorded-journal.jsonl`, a
  chain of visibly invented events, and `packages/observer/test/report.test.ts` ("a report from the
  recorded journal: figures with coverage and gaps, deliveries by fixed id"; amounts calculated by
  hand).
- **A SPEC run with origin and classification in a pre-calculated journal:** the same journal and
  `report.test.ts` ("the SPEC run of the pre-calculated journal: runs, role time and usage once per
  cut, origin and classes"; "missing SPEC information is unknown, disagreement is conflicting, never
  no SPEC").
- **Real inputs:** each package from M2.2 to this one ran its code over the maintainer's own
  telemetry before review; only counts and sums were compared, and nothing of that data is in this
  repository.

## Claims

Each row names the claim's acceptance, the evidence at the evidence commit and what is not shown.

| Claim                        | Acceptance                                                                                                                                                                                                   | Evidence at the evidence commit                                                                                                                                                                                                                                                                                                                                                        | Not shown                                                                                                                                                                 | Result  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| 7                            | Router and verification results equal with a healthy, an absent and a broken observer; evidence reusable during namespace writes; an invalid record excluded and disclosed as a gap while delivery continues | `cli/test/claim-7.test.ts`: router results on the real seam in six observer states (an approving job in all six, a requesting and a probe-blocked job in three), the view binding unchanged during namespace writes, an invalid record disclosed while `observe` exits 0 and judges the delivery as before; recorded verification results replayed through the observer in every state | Verification results only as the replayed recorded example at library level: verification itself arrives in M4 and `temrax observe` does not read its results yet (gap 1) | Partial |
| 8, at the telemetry boundary | Each boundary refuses an invalid example and an unknown version and accepts the valid twin                                                                                                                   | Each adapter: `telemetry/test/router-result.test.ts`, `verify-result.test.ts`, `claude-transcript.test.ts`, `codex-rollout.test.ts`, `claude-hook.test.ts`, `read.test.ts`; the event and journal entry: `schema/test/observer-event.test.ts`; the inbox write boundary: `observer/test/claim-20.test.ts`; the command's input: `cli/test/observe.test.ts`                             | –                                                                                                                                                                         | Passed  |
| 13                           | Costs and times correct within the declared coverage, missing data a gap; hand-calculated token and rate examples; an unknown format version and a model without usage never zero                            | `pricing/test/valuation.test.ts` (hand-calculated responses and attempts), `observer/test/analysis.test.ts` (a hand-calculated delivery), `telemetry/test/router-result.test.ts` (claim 13), `analysis.test.ts` ("gaps stay gaps"), `report.test.ts` (unknown, never zero)                                                                                                             | – (the limits in gaps 4 to 9 are disclosed as gaps, intervals or upper bounds, which is what the claim asks)                                                              | Passed  |
| 20, P2 part                  | Canaries in free text, path and session absent; allowed fields kept                                                                                                                                          | `observer/test/claim-20.test.ts` (case pairs on both destinations), the counter-test `claim-20-oracle.test.ts`                                                                                                                                                                                                                                                                         | The team ref belongs to team mode                                                                                                                                         | Passed  |

## P2 requirement rows

The acceptance column of each P2 row in [the register](../requirements/README.md), with its evidence at the evidence commit.

| Row                                      | Acceptance                                                                                                     | Evidence at the evidence commit                                                                                                                                                                                                                                                      | Not shown                                                                                                                                                      | Result  |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| REQ-OBS-001                              | Claim 7 on router and recorded verification results; the gate under REQ-GATE-001                               | Claim 7 above                                                                                                                                                                                                                                                                        | Verification part as claim 7; the gate belongs to the review and gate phase                                                                                    | Partial |
| REQ-OBS-002                              | Append-only behaviour tested; P2 evidence                                                                      | `observer/test/journal.test.ts` (both destinations: entries chain from 0, earlier lines byte-identical, a rewritten or reordered entry breaks the chain), `collector.test.ts`, `inbox.test.ts` (emit is synchronous and does not wait for a collector holding the lock); this record | –                                                                                                                                                              | Passed  |
| REQ-OBS-003                              | Claim 13 and a P2 report generated from a recorded journal                                                     | Claim 13; `observer/test/report.test.ts` with the recorded journal                                                                                                                                                                                                                   | Time by phase and reason for waiting: no source records time spans of review, verification, QA and gate or waiting reasons (gap 5)                             | Partial |
| REQ-OBS-004                              | The default predicate against hand-classified examples                                                         | `observer/test/predicates.test.ts` (default and interim predicate, each missing part named)                                                                                                                                                                                          | –                                                                                                                                                              | Passed  |
| REQ-OBS-005                              | Claims 13 and 8; a recorded example per source in a contract test                                              | One recorded example per source in `telemetry/test/fixtures` with its contract test; claims 8 and 13 above                                                                                                                                                                           | Verification results only in the recorded format and not read by `observe` (gap 1); Claude Code hook records have no writer before the client adapter (gap 10) | Partial |
| REQ-OBS-006                              | Claim 20                                                                                                       | Claim 20; `observer/test/isolation.test.ts` (only local Node modules; Git runs only plumbing subcommands, push and fetch refused before a process)                                                                                                                                   | –                                                                                                                                                              | Passed  |
| REQ-OBS-007, P2 part (`file`, `git-ref`) | Claim 20                                                                                                       | Claim 20 on both destinations; both destinations in `journal.test.ts` and `collector.test.ts`                                                                                                                                                                                        | The team ref belongs to team mode                                                                                                                              | Passed  |
| REQ-OBS-009                              | A record with a host path, free text and a secret-shaped line is shortened, discarded or filtered              | `observer/test/claim-20.test.ts` (path forms pseudonymized or shortened, free text off drops the note, secret shapes drop it or refuse the record)                                                                                                                                   | – (gap 11 names the limit with free text switched on)                                                                                                          | Passed  |
| REQ-OBS-011                              | A hand-calculated delivery with a failed attempt, an expected measurement source and a classified intervention | `observer/test/analysis.test.ts` ("a hand-calculated delivery: full cost with the failed round, coverage, interventions and shares")                                                                                                                                                 | No source records owner interventions (gap 6)                                                                                                                  | Partial |
| REQ-OBS-012                              | An evaluation run absent from the operational report                                                           | `cli/test/observe.test.ts`, `observer/test/report.test.ts`, `collector.test.ts`                                                                                                                                                                                                      | –                                                                                                                                                              | Passed  |
| REQ-CORE-005, P2 part (`observe`)        | Each command through the CLI in its phase                                                                      | `cli/test/observe.test.ts` (eleven cases through the CLI entry)                                                                                                                                                                                                                      | Other commands belong to later phases                                                                                                                          | Passed  |
| REQ-CORE-011, P2 part (telemetry)        | An unknown version is a reported gap, never zero and never a block                                             | `telemetry/test/read.test.ts` and the adapter tests; `observer/test/analysis.test.ts`; `cli/test/claim-7.test.ts` (an unknown-version record disclosed while `observe` exits 0)                                                                                                      | –                                                                                                                                                              | Passed  |
| REQ-NFR-007                              | The share of verification runs, review, QA and gate against a hand-calculated delivery                         | `observer/test/analysis.test.ts` (the same hand-calculated delivery, cost and time shares)                                                                                                                                                                                           | No source records time spans of verification, review, QA and gate (gap 5)                                                                                      | Partial |
| REQ-SPEC-013, P2 part (schema, report)   | A report against a hand-calculated journal; missing information unknown, never "no SPEC"                       | `observer/test/report.test.ts` (the SPEC run of the pre-calculated journal; missing information unknown, disagreement conflicting)                                                                                                                                                   | Reporting from SPEC runs belongs to P5                                                                                                                         | Passed  |
| REQ-PROD-002                             | Each command in a repository configured only for it; P1 evidence of standalone routing                         | `cli/test/observe.test.ts` in a project whose configuration holds only the observation section; standalone routing in the [router record](router-evidence.md)                                                                                                                        | The verify and review commands do not exist yet (M4 and the review phase)                                                                                      | Partial |

REQ-ROUTER-001 was partial at the P1 record because claim 7 belonged to P2; its router part is the
claim 7 row above.

## Open gaps

1. **Verification results.** Verification arrives in M4. Until then the `verify-result` source reads
   only the recorded format `recorded-1`, `temrax observe` reads no verification results, and claim
   7 for verification rests on the recorded example replayed through the observer at library level
   (claim 7, REQ-OBS-001, REQ-OBS-005).
2. **The namespace declaration and the router.** The router does not consult the declaration. Its
   view stays unaffected because it is built from the objects of the two named commits only: the
   namespace's files are ignored by Git (the observer writes `.gitignore` with `*`) and its refs lie
   outside the commit graph. A file below the namespace committed into a candidate is part of that
   candidate's view. Verification is to exclude the namespace by its declaration (record 0013,
   decision 3).
3. **Pull request facts.** Review rounds, the ready time and CI of a pull request have no local
   source; they need a GitHub source.
4. **`codex-auto-review` usage** has no catalog entry: the provider's rate card names neither its
   model nor an API rate. Such usage is the gap `model_not_in_catalog` with its model id.
5. **Time spans of review, verification, QA and gate, and waiting reasons:** no source records them;
   the report names `time_not_recorded` per phase (REQ-OBS-003, REQ-NFR-007).
6. **Owner interventions:** no source records them; the report names `interventions_not_recorded`
   (REQ-OBS-011).
7. **Claude cache writes:** the event carries no cache-write tier, so a Claude usage with cache
   writes is valued as an interval over both write tariffs.
8. **Long-context overstatement in `result.json`:** the router prices an attempt's summed usage at
   the long-context rate once the sum passes the threshold, although each response may stay below
   it. Valuation takes the recorded amount as an upper bound and counts `long_context_possible`; the
   result schema stays unchanged in P2.
9. **Probe-gate cost:** a CLI attempt's read-profile probe is not in `result.json`; the report names
   `probe_gate_cost`.
10. **Claude Code hook records:** the hook source and its projection exist with a recorded example;
    nothing writes hook records before the client adapter (P5).
11. **Free text switched on:** the note filter removes paths, identifiers and secret shapes, but it
    cannot know a project's private words; free text stays off by default.
12. **Router results of other formats:** results without a schema version (an older router format)
    are unknown-format gaps, never costs.
