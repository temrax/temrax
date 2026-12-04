# Design note: verify contracts

Scope: the contracts the P4 verify packages build on. Records
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 1–11,
[0005](../architecture/adr/0005-interfaces-and-schemas.md) decisions 3–6,
[0008](../architecture/adr/0008-persistence-and-state.md) decisions 3–6,
[0011](../architecture/adr/0011-operating-modes-and-gate.md) decisions 2 and 5,
[0013](../architecture/adr/0013-fail-open-observer.md) decisions 3 and 5,
[0016](../architecture/adr/0016-self-hosting-and-stages.md) decision 2; REQ-STACK-001, -004, -005,
-009, REQ-VCS-007, REQ-VERIFY-003, -006, -014 to -016, -018, -021, -022, REQ-CORE-007, REQ-CONFIG-008
and claim 8 at every new boundary. Written new; no plan, selection or execution logic. Two pull
requests: (a) the records and configuration version 4, (b) the protocol, interfaces and result format.

## Records (`@temrax/schema/verify`)

One schema file per kind, `verify-<kind>-v1.schema.json`; `parseVerifyRecord(text, kind)` refuses
like the configuration reader (`invalid_json`, `invalid_document`, `unsupported_version`,
`secret_value`; at most 4 MiB) and checks the exact `schemaVersion` token, then `kind`, the closed
structure and the rules below. A record of another kind is `invalid_document`. Every field is
required (`null` for no value). Value forms: Git object IDs (40 or 64 lowercase hex, one length per
record), digests (SHA-256 of the exact bytes of the record or artifact they name), run IDs (32 hex),
repository-relative POSIX paths (no empty, `.` or `..` segment, no backslash, colon or control
character), configuration identifiers, timestamps as in the observer event. Lists of paths and
identifiers are sorted and unique. No record holds free text, an absolute path or a raw value.

| Kind            | Fields                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract-head` | `package`, `scope` (`repository` or path prefixes), `risks`, `criteria` (`id`, `tests`), `protective`                                                                                                                                               |
| `step`          | `id`, `label` (display only), `class` (`build`, `static`, `test`), `testKind` and `runner` (test only), `members`, `command` (`tool`, `args`, `cwd`), `inputs`, `outputs`, `resources`, `needs` (`window`, `capture`), `fixed`, `risks`, `criteria` |
| `base-plan`     | `base`, `configuration`, `adapter` (`name`, `version`), `changed`, `unknown`, `selection` (`complete`, `unknown`), `unknownPolicy`, `groups` (`group`, `steps`, `fixed`), `steps`                                                                   |
| `plan-scaffold` | `binding`, `groups` (`group`, `members`, `fixed`, `steps`)                                                                                                                                                                                          |
| `plan-approval` | `binding`, `scaffold`, `mode` (`single-user`, `team`), `approver` (`role`, `profile`), `decisions` (`group`, `decision`, `reason`, `evidence` as path and line), `approvedAt`                                                                       |
| `dispatch`      | `run`, `sequence`, `step`, `attempt` (1 or 2), `binding`, `approval`, `effective` (`inputs`, `environment`, `tool`), `acquisition`, `startedAt`                                                                                                     |
| `step-record`   | `run`, `step`, `class`, `attempt`, `origin` `fresh` with `receipt` (`dispatch`, `endedAt`, `exit`, `outcome`, `report`, `cases`, `outputs`) or `reused` with `original` (`record`, `run`, `head`, `tree`, `base`)                                   |
| `green-record`  | `binding`, `scaffold`, `approval`, `run`, `mode`, `steps` (`step`, `record`), `finishedAt`                                                                                                                                                          |
| `marker`        | `revision`, `lastGreen`, `running` (`null` or `run`, `candidate`, `since`, `holder`, `host`), `updatedAt`                                                                                                                                           |

`binding` is `head`, `tree`, `base`, `package`, `contract` (digest of the contract head), `profile`
(environment profile digest) and `basePlan` (REQ-VERIFY-004). A step's `id` is the SHA-256 of its
identity fields (`class`, `testKind`, `runner`, `members`, `command`, `inputs`, `outputs`,
`resources`) in a fixed canonical form; the reader recomputes it, so a display name never makes
identity (decision 4). Rules beyond the JSON Schema: group and step references resolve; `unknown`
lies within `changed` and makes `selection` `unknown`; a run reason never excludes and an exclude
reason never runs; every decision names evidence; a fresh `passed` receipt needs exit 0, and for a
test a report and at least one case with no failure (claim 18); a reuse names a `passed` original;
case counts add up.

## Configuration version 4

`config-v4.schema.json` equals version 3 with `schemaVersion: 4` and the opened `evidence` section
(REQ-CONFIG-009); versions 1 to 3 stay byte-identical (hash-pinned) and mean what they meant. All
fields are optional; the loader fills `evidenceDefaults` for version 4 only, overrides cannot touch
the section, and `evidenceSettings(config)` gives versions 1 to 3 the defaults.

| Field                       | Meaning                                                           | Default                 |
| --------------------------- | ----------------------------------------------------------------- | ----------------------- |
| `verify.unknown`            | `broad` or `block` for unmapped inputs (REQ-VERIFY-003)           | `broad`                 |
| `verify.growthApproval`     | case growth in percent above which an approver decides (0–100000) | 20                      |
| `verify.effectLevel`        | `observing` or `required` (REQ-CONFIG-008, REQ-VERIFY-022)        | `observing`             |
| `git.approvalRef`           | ref of plan approvals (REQ-VERIFY-006)                            | `refs/temrax/approvals` |
| `git.markerRef`             | ref of the marker store (REQ-VCS-007)                             | `refs/temrax/marker`    |
| `collection.recommendAfter` | merges after which an aggregate run is recommended (1–10000)      | 10                      |
| `store.destination`         | evidence store, `local` or `ci-artifact` (REQ-VERIFY-018)         | `local`                 |
| `stack.adapter`             | name of the installed stack adapter                               | `node`                  |

Refs are `refs/…` with lowercase segments, never below `heads/`, `tags/`, `remotes/` or `notes/`,
never one inside the other, and never below the observation namespace (REQ-VERIFY-021). Version 5
and above are `unsupported_version`. **This repository's file stays version 3**: the `pin-5` reader
refuses version 4, so the pinned router keeps reading version 3 at every review base; a test asserts
it. The file moves with `pin-6` (M4.12).

**Freezing.** A version is frozen from the first pin whose reader knows it (configuration 1 to 3,
pin-6 for version 4 and the records). Until then a later M4 package may only add optional fields or
allowed values; nothing accepted becomes refused and no field changes meaning.

## Stack-adapter protocol (`temrax-stack`, version 1)

JSON only, no callbacks (decisions 9 to 11). **stdio is the first transport, and the only one of
version 1.** The adapter named by `evidence.stack.adapter` runs from the installation (the pinned tool
checkout or the installed package), never from configuration text or the candidate (REQ-STACK-005);
its argument vector is fixed, nothing from a request or a command line is passed through. Verify runs
it through the supervisor's streaming execution with an explicit environment and the bound tree's
checkout as working folder: one request document on stdin, one response document on stdout, read
only after the confirmed end with exit code 0; stderr is never data. One process per request: the
adapter cannot ask the core anything. The shipped adapters (`node` in M4.7, `python` in M4.8) are the
first users, so claim 8 runs on a real stdio answer; a configured command for adapters in other
languages (REQ-STACK-009) waits for a first such user.

A request is `protocol`, `version`, `operation`, `tree` and `input`; a response echoes `protocol`,
`version`, `operation` and `request` (SHA-256 of the request bytes) and carries `outcome` `answered`
with `output` or `refused` with a reason. The five operations are the five parts of REQ-STACK-001:
`describe` (contract and register as data: name, version, path classes, test kinds, runners, risk
classes, fixed obligations), `layout` (path classes of given paths), `affected` (affected tests,
groups and unmapped paths of the changed paths), `steps` (step definitions with build, static and
test commands as data, runner qualification and input binding) and `evidence` (a finished step's
report: cases, inventory per file, capture-environment fingerprint, runner evidence). Commands are
data the core runs through the supervisor (decision 11). Any decoding failure, a mismatched echo or
a refused answer blocks: selection becomes `UNKNOWN`, a step `blocked`; never success or empty.

## Interfaces (`@temrax/core/evidence`)

`StackTransport` (`exchange(request) → response` text) and `stackAdapter(transport)`, the five parts
as typed calls that encode requests and decode answers exactly; `RunnerPlugin` (`qualify(step)` →
`qualified` or `blocked` with reason, `evidence(report, step)` → cases, inventory, fingerprint, image
captures) for adapter authors (REQ-STACK-006); `MarkerStore` (`kind`, `read()`, `compareAndSet`)
holding a `marker` record; `EvidenceStore` (`destination`, `put(bytes) → digest`, `get(digest)`) with
`readEvidence`, which re-hashes and refuses a mismatch. Core imports only `schema`; adapters (row 3)
and `verify` (row 8) depend on core, never on each other. Stubs of a stack adapter (a child process
over stdio) and a runner satisfy the interfaces in core's tests.

## Verify result format v1 (`@temrax/schema/verify-result`)

What the telemetry source reads instead of `recorded-1` (M4.11 adds the adapter version;
`recorded-1` stays readable): `run` (SHA-256 pseudonym), `verdict` (`passed`, `failed`, `blocked`),
`reason` (code or `null`), `mode`, `gateValid` (`boolean` or `null`), `candidate`, `tree`, `base`,
`timing` (`startedAt`, `endedAt`), `counts` (obligations, fresh, reused, passed, failed, blocked,
cases or `null`), `plan` (`basePlan`, `scaffold`, `approval` digests, `bound`). No free text, path or
raw identifier; `passed` needs a bound plan and no failed or blocked obligation.

## Threat model

External boundary, read exactly: configuration files of every version, every record of these
schemas read from disk or Git, adapter answers parsed from text. In scope: an invalid or
unknown-version record accepted; a version 1 to 3 configuration refused or changed in meaning; this
repository's configuration forced to version 4; a protocol that lets an adapter call back into the
core or pass arguments through; an interface that lets a domain package import an adapter or the
observer; a result format that carries free text, paths or raw identifiers. Internal boundary,
trusted: values handed between Temrax modules; hostile objects from own callers are out of scope.
Out of scope: later packages' content, performance.

Evidence: claim 8 pairs per kind and field, version 1 to 3 schema hashes and unchanged loads of
every configuration on the host, stub adapter and runner, a second review of the schema and loader
files, and a counter-test against an oracle written from the requirements, records and contract
texts alone.
