# Design note: verify contracts

Scope: the contracts the P4 verify packages build on. Records
[0004](../architecture/adr/0004-stack-and-runner-adapters.md) decisions 1–11,
[0005](../architecture/adr/0005-interfaces-and-schemas.md) decisions 3–6,
[0008](../architecture/adr/0008-persistence-and-state.md) decisions 3–6,
[0011](../architecture/adr/0011-operating-modes-and-gate.md) decisions 2 and 5,
[0013](../architecture/adr/0013-fail-open-observer.md) decisions 3 and 5,
[0016](../architecture/adr/0016-self-hosting-and-stages.md) decision 2; REQ-STACK-001, -004, -005,
-006, -009, REQ-VCS-007, REQ-VERIFY-003 to -006, -014 to -016, -018, -021, -022, REQ-CORE-007,
REQ-CONFIG-008 and claim 8 at every new boundary. Written new; no plan, selection or execution
logic. Two pull requests: (a) the records and configuration version 4, (b) the protocol, interfaces
and result format. The JSON Schema files are the full contract; this note names their content.

**Versions.** Every contract here is frozen when the pull request that adds it merges, like
configuration versions 1 to 3: any widening, narrowing or change of meaning needs a new integer
version, and the earlier reader and examples stay. Every reader takes the version token by its exact
decimal value (`1`, `1.0`, `10e-1` read as 1; absent, fractional or below 1 is `invalid_document`;
any other integer `unsupported_version`), checks it before the structure, and never rounds.

## Records (`@temrax/schema/verify`)

One schema file per kind and version, `verify-<kind>-v<n>.schema.json`: every kind at version 1,
the contract head and the plan approval also at version 2. `parseVerifyRecord(text, kind)` refuses
with `invalid_json`, `invalid_document`, `unsupported_version` or `secret_value` in this order: size
(at most 8 MiB of UTF-8 bytes), JSON syntax, duplicate and prototype keys, fixed secret shapes, the version, `kind`
(another kind is `invalid_document`), the closed structure, the rules below. Every field is
required, `null` for no value. Value forms: Git object IDs (40 or 64 lowercase hex, one length per
record); digests (SHA-256 hex of the exact bytes of the record or artifact named); run IDs (32 hex);
counts (integers 0 to 2^53 − 1); repository-relative POSIX paths (at most 1024 characters, no empty,
`.` or `..` segment, no backslash, colon, `*?"<>|` or control character, well-formed Unicode); path
prefixes (a path, a folder ending in `/`, or `repository` for the whole tree); identifiers
(`[a-z][a-z0-9_-]{0,63}`); package IDs (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`); UTC timestamps as in the
observer event. Lists of paths and identifiers are sorted and unique. No record holds free text, an
absolute path or a raw environment value.

| Kind            | Fields                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contract-head` | `package`, `scope` (path prefixes), `risks`, `criteria` (`id`, `tests`), `protective`                                                                                                                                                                                                                                                                            |
| `step`          | `id`, `label` (display only), `class` (`build`, `static`, `test`), `testKind`, `runner` (both set exactly for `test`, which also needs a member), `members`, `command` (`tool` identifier, `args` up to 1024 arguments by grammar or the step's own paths, `cwd`), `inputs`, `outputs`, `resources`, `needs` (`window`, `capture`), `fixed`, `risks`, `criteria` |
| `base-plan`     | `base`, `configuration` (digest), `adapter` (`name`, `version`), `changed`, `unknown`, `selection` (`complete`, `unknown`), `unknownPolicy` (`broad`, `block`), `groups` (`group`, `steps`, `fixed`), `steps`                                                                                                                                                    |
| `plan-scaffold` | `binding`, `groups` (`group`, `members`, `fixed`, `steps`), `inventory` (`total`, `kinds` and `groups` with `cases` each)                                                                                                                                                                                                                                        |
| `plan-approval` | `binding`, `scaffold`, `mode` (`single-user`, `team`), `approver` (`role`, `profile`), `decisions` (`group`, `decision`, `reason`, `evidence`: 1–64 of `path` and `line`), `growth` (`initial`, `previous`, `decision` `within` or `approved`, `approver`), `approvedAt`                                                                                         |
| `dispatch`      | `run`, `sequence`, `step`, `attempt` (1 or 2), `binding`, `approval`, `effective` (`inputs`, `environment`, `tool` digests), `acquisition` (slot hold or `null`), `startedAt`                                                                                                                                                                                    |
| `step-record`   | `run`, `step`, `class`, `attempt`, `outcome` (`passed`, `failed`), `origin` `fresh` with `receipt` (`dispatch`, `endedAt`, `exit` 0–4294967295 or `null`, `report`, `cases` with `total`, `passed`, `failed`, `skipped`, `outputs`) or `reused` with `original` (`record`, `run`, `head`, `tree`, `base`)                                                        |
| `green-record`  | `binding`, `scaffold`, `approval`, `run`, `mode`, `steps` (`step`, `record`), `finishedAt`                                                                                                                                                                                                                                                                       |
| `marker`        | `revision`, `lastGreen`, `running` (`null` or `run`, `candidate`, `since`, `holder` as the slot-state holder, `host` pseudonym), `updatedAt`                                                                                                                                                                                                                     |

`binding` is `head`, `tree`, `base`, `package`, `contract` (contract head digest), `profile`
(environment profile digest) and `basePlan` (REQ-VERIFY-004). A step's `id` is the SHA-256 of the
JSON array of its identity fields (`class`, `testKind`, `runner`, `members`, `command`, `inputs`,
`outputs`, `resources`); the reader recomputes it, so a display name never makes identity (decision
4). Approval reasons are two closed lists: a `run` decision takes `fixed`, `affected`, `risk`,
`criterion`, `changed_test` or `broad`, an `exclude` decision `unaffected` or `covered`. Rules
beyond the JSON Schema: a command argument follows a grammar of flags, `--name=value` options,
plain values without `/` and relative paths, `.` included (no space, drive, response file,
variable assignment, absolute or parent path anywhere in it), or is exactly one of the step's own
paths that a tool cannot read as an option, response file, assignment or list of parts; commands run as an
argument vector, never through a shell; group and step references resolve, every plan step lies in a group, and a
group holding a fixed step is fixed (REQ-VERIFY-005); `unknown` lies within `changed` and makes
`selection` `unknown`; the scaffold's inventory names each group once and its kinds add up to the
total; a team approval names a model profile (REQ-VERIFY-024); growth `approved` names an approver,
`within` none; a fresh `passed` receipt needs exit 0, and for a test a report and cases with at least
one passed and none failed (claim 18); a reuse is `passed`; case counts add up; the green record's
steps and records are unique. The scaffold's inventory is the executable case count taken before
any dispatch; the approval binds it through the scaffold digest and records the comparison basis
(`initial` and `previous` scaffold digests) and whether growth needed and got an approver
(REQ-VERIFY-016).

**Team confirmation (REQ-VERIFY-024).** Only a team uses confirmation or exclusions in a queue.
A single-user queue takes all selected work. The historical version 2 approval is
version 1 plus `subject`: the `base`, `head` and `tree` of a pull request's predicted merge. The
`binding` names the merge commit the confirming command formed; the base and the pull request's
head are its parents. Beyond version 1's rules:

- the binding's `base` and `tree` equal the subject's;
- the approver is the role `architect` and names a model profile;
- every Git object ID of the record has one length.

`temrax verify confirm` writes it in the architect's own session, never in the implementer's, into
the base's approval store. `temrax verify confirmation` answers whether one is stored for a subject
and a contract digest; the gate launcher asks it before the enqueue (row M7.5c).

**The confirmation binds the selection; the server binds its own environment** (owner decision
2026-12-10, variant C, REQ-VERIFY-020 and REQ-VERIFY-024 as amended). A confirmation made on the
architect's host names that host's environment profile and counts the cases there; neither carries
over. The server's plan, its approval and its green record name the server's own profile, and V's
run checks its environment against that binding before each dispatch, as every run does.

**The server's reading of a confirmation** (`@temrax/verify`, row M7.5b2). Two pure functions take
a confirmation as stored (the version-2 approval with the scaffold and base plan it names) and the
server's plan for the group commit (its scaffold and the base plan that scaffold names). Records that
do not belong together (an approval that does not name the scaffold or base plan given with it, or a
scaffold whose binding differs from the approval's; a server scaffold that does not name its base
plan) refuse with `invalid_plan`. Neither reads Git or a store; the queue run applies them twice,
in P before V and in G after it (row M7.6a, below).

- `correspondence(confirmed, server, head)` (REQ-VERIFY-024): `corresponds` when the server's binding
  names the confirmed subject's base and tree, `head` is the subject's pull request head, and the
  selection is the same: the server's scaffold equals the confirmed scaffold in every field but the
  merge commit its binding names, the environment profile and the case inventory. So the binding's
  base, tree, package, contract and base plan, and the groups with their steps, fixed flags and
  members are equal; the decisions are the confirmation's own, which the server approval carries
  unchanged. The base plan is compared whole: it is computed from Git's objects and the
  configuration at the base alone, and its commands name tools and repository-relative folders,
  never a tool path or a host value, so the same base and tree give the same base plan on every
  platform. Otherwise `differs` with the first field that does not hold, in this order: `base`,
  `tree`, `head`, `selection`.
- `transferConfirmation(confirmed, server)` (REQ-VERIFY-020, decision D-7), for another tree:
  `configuration_changed` when the base plans name another configuration digest or another stack
  adapter (name or version), checked first; else `transfers` when every condition below holds, and
  otherwise `confirmation_stale` with the first that does not:
  1. `group_excluded`: the confirmation's decisions are all `run`;
  2. `groups_changed`: the same group identities;
  3. `members_changed`: the same members in each group;
  4. `fixed_changed`: the same fixed obligations, the identities of the base plans' fixed steps;
  5. `contract_changed`: the same contract head digest.

  The environment profile is no condition: the server binds its own.
  With nothing excluded every group runs, so a base move with test impact can deselect nothing; the
  case inventory may differ, and growth is checked after the run. The confirmation decides what is
  selected, not how a step runs: a non-fixed step whose command changed but whose members are the
  same transfers; a command moved by a selection rule or the adapter is `configuration_changed`.

**The server plan in the queue run** (`@temrax/verify`, row M7.6a;
[queue gate](queue-gate.md), "Trust boundaries of G and V"). Pure functions but the first:

- `writeReadOnlyTree(target, commit, folder)` writes the regular files of a commit's tree from Git's
  objects into a new folder, byte for byte, with Git in verification's environment; no checkout
  runs, so no filter, smudge, attribute, line-end conversion or LFS applies. A symbolic link, a
  gitlink or a path that could leave the folder refuses (`tree_entry_refused`), and so does a folder
  that exists with anything in it (`folder_not_empty`), before anything is written.
- `chooseConfirmation(stored, { base, head, contract }, isAncestor)`: of the version-2 approvals
  for the pull request head and contract, the one whose subject base is the run's base B; else the
  newest whose base is an ancestor of B, ties by digest; never one whose base is no ancestor.
- `planServerRun(confirmed, { binding, basePlan })`: P's decision before V. `run` with the path
  (`correspondence` when the server's binding names the confirmed base and tree, else `transfer`),
  the groups and the obligations: the confirmed groups that run on the correspondence path, every
  group on the transfer path. On the confirmed tree the correspondence test decides before V: another
  selection or pull request head is `confirmation_stale` (`selection_changed`, `head_changed`); a
  transfer condition that does not hold is
  `confirmation_stale` with it, before any case is counted; a moved rule is
  `configuration_changed`.
- `serverApproval(confirmed, scaffold, { head, plannedAt, basis })`: the approval V runs under,
  derived and never stored by a person: a version-2 approval of the server scaffold with the
  confirmation's mode, approver, decisions and growth decision, approved at `plannedAt`. Its growth
  basis is `basis`, the server's (row M7.6b): the chosen entries, or the scaffold itself with none.
  The confirmation's named `initial` and `previous` are host scaffolds and are not used. Its subject is the
  server's: the base and tree of the server's binding and the pull request head `head`, since a
  version-2 approval's binding names its subject's base and tree. A confirmation for another head
  is then stale in the correspondence test (`head`). A growth basis
  that named the confirmed scaffold names the server scaffold. V derives it from the scaffold of the
  cases it counted; G derives it again from P's plan and V's case inventory and compares the
  digests. Decisions for other groups than the scaffold's refuse with `invalid_plan`.

## Configuration version 4

`config-v4.schema.json` equals version 3 with `schemaVersion: 4` and the opened `evidence` section
(REQ-CONFIG-009); versions 1 to 3 stay byte-identical (hash-pinned) and mean what they meant. All
fields are optional; the loader fills `evidenceDefaults` for version 4 only, overrides cannot touch
the section, and `evidenceSettings(config)` gives versions 1 to 3 the defaults.

| Field                       | Meaning                                                                                                    | Default                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------- |
| `verify.unknown`            | `broad` or `block` for unmapped inputs (REQ-VERIFY-003)                                                    | `broad`                    |
| `verify.growthApproval`     | case growth in percent above which an approver decides (0–100000)                                          | 20                         |
| `verify.effectLevel`        | `observing` or `required` (REQ-CONFIG-008, REQ-VERIFY-022)                                                 | `observing`                |
| `verify.stateDir`           | slot state folder of verify runs, by the name rule of `execution.slots.stateDir` (REQ-SUP-005)             | `execution.slots.stateDir` |
| `git.approvalRef`           | ref of plan approvals (REQ-VERIFY-006)                                                                     | `refs/temrax/approvals`    |
| `git.markerRef`             | ref of the marker store (REQ-VCS-007)                                                                      | `refs/temrax/marker`       |
| `collection.recommendAfter` | merges after which an aggregate run is recommended (1–10000)                                               | 10                         |
| `store.destination`         | evidence store, `local` or `ci-artifact` (REQ-VERIFY-018)                                                  | `local`                    |
| `stack.adapter`             | identifier of the installed stack adapter                                                                  | `node`                     |
| `stack.checks`              | build and static kinds the adapter must plan (`build`, `format`, `lint`, `typecheck`, each once; claim 11) | absent (none required)     |

Refs are `refs/` and 1 to 16 lowercase segments of letters and digits joined by single `.`, `_` or `-`,
at most 255 characters, never below `heads/`, `tags/`, `remotes/` or `notes/`, never ending a segment
in `.lock`; approval ref, marker ref and the observation namespace's ref root never equal or contain
one another (REQ-VERIFY-021), checked where a layer states them and always in the effective result.
The [configuration reader](../../packages/core/CONFIGURATION.md) defines the supported
project versions. The selected tool must understand the base configuration.

## Stack-adapter protocol (`temrax-stack`, version 1)

JSON only, no callbacks (decisions 9 to 11). **stdio is the first transport, and the only one of
version 1.** The adapter named by `evidence.stack.adapter` runs from the installation (the pinned tool
checkout or the installed package), never from configuration text or the candidate (REQ-STACK-005);
its argument vector is fixed and nothing from a request, a command line or the candidate is passed
through. Verify runs it through the supervisor's streaming execution with an explicit environment
and the bound tree's checkout as working folder: one request document on stdin, one response
document on stdout, read only after the confirmed end with exit code 0; stderr is never data. One
process per request: the adapter cannot ask the core anything. The shipped adapters (`node` in M4.7,
`python` in M4.8) are its first users, so claim 8 runs on a real stdio answer; a configured command
for adapters in other languages (REQ-STACK-009) waits for a first such user and a new configuration
version.

`@temrax/schema/stack-protocol` with `stack-request-v1.schema.json` and
`stack-response-v1.schema.json`. A request is `protocol` (`temrax-stack`), `version` 1, `operation`,
`tree` and a closed `input`; a response is `protocol`, `version`, `operation`, `request` (SHA-256 of
the exact request bytes), `outcome` and either `output` (closed per operation) or `reason`
(`unsupported_operation`, `invalid_request`, `unreadable_tree`, `tool_failed`, `unavailable`).
`parseStackResponse(response, request)` reads the response exactly in the record order above (at
most 16 MiB), takes `version` by its exact token, and refuses a different operation or request
digest with `mismatched_answer`; answers refer only to paths and steps of their request (members of the requested group, files of the requested step of its test kind, listed cases only from a listing report). Step drafts in
answers carry no `id`, the core computes it; steps in requests carry their `id`.

| Operation   | Input                         | Output (part of REQ-STACK-001)                                                                                                                                                                                                        |
| ----------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe`  | –                             | `adapter`, `adapterVersion`, `pathClasses`, `testKinds`, `runners` (`runner`, `runnerVersion`), `riskClasses`, fixed steps                                                                                                            |
| `layout`    | `paths`                       | `classes`: each path once with a path class or `null` (unmapped)                                                                                                                                                                      |
| `affected`  | `changed` paths               | `tests` (`path`, `testKind`), `groups` (`group`, `members`), `unknown` (within `changed`)                                                                                                                                             |
| `steps`     | `groups` (`group`, `members`) | per group the step bodies with build, static and test commands as data, the runner's `qualification`, an optional `listing` command and where the step's `report` comes from (a file among its outputs, or its stdout the core saves) |
| `inventory` | steps, listing `reports`      | per step `listed` with `files` (`path`, `testKind`, `cases`), `not_listable` or `failed`: executable cases before dispatch, read from the reports of the listings the core ran                                                        |
| `evidence`  | a step body, `report`, `exit` | `cases`, `files` (`path`, `testKind`, `cases`, `failed`), capture `fingerprint` or `null`, `images` (`case`, `capture`)                                                                                                               |

A qualification is `qualified` or `blocked` with `runner_unqualified`, `capture_unproven` or
`window_required`. Any refusal of the reader, a refused answer or a `blocked` qualification blocks:
selection becomes `UNKNOWN`, the obligation `blocked`, a `failed` inventory blocks the start, and for a `not_listable` step the core compares case growth on the run's own report (the `evidence` files) before any green result; never
success, zero or empty.

## Interfaces (`@temrax/core/evidence`)

`StackTransport` (`exchange(request) → response` text) and `stackAdapter(transport, tree)`, the six
operations as typed calls that encode requests and decode answers with `parseStackResponse`;
`RunnerPlugin` (`runner`, `runnerVersion`, `qualify(step)` → qualification, `evidence(report, step, exit)`
→ the `evidence` output) for adapter authors (REQ-STACK-006); `MarkerStore` (`kind`, `read()` text or
`null` when never written, `compareAndSet(expected, next)`) holding a `marker` record; `EvidenceStore`
(`destination`, `put(bytes) → digest`, `get(digest) → bytes` or `null`) with `readEvidence`, which
re-hashes and refuses a mismatch; `evidenceSettings`. Core imports only `schema`; adapters (row 3)
and `verify` (row 8) depend on core, never on each other or on the observer. Stubs of a stack adapter
(a child process over stdio) and a runner satisfy the interfaces in core's tests.

## Verify result format, version 1 (`@temrax/schema/verify-result`)

What the telemetry source reads instead of `recorded-1` (M4.11 adds the adapter version;
`recorded-1` stays readable). `verify-result-v1.schema.json`, `parseVerifyResult(text)` with the
record refusal codes and order (at most 64 KiB). Fields, all required: `schemaVersion` 1, `kind`
`verify-result`, `run` (SHA-256 pseudonym of the run ID), `verdict` (`passed`, `failed`, `blocked`),
`reason` (`null`, or for `failed` `red_evidence`, for `blocked` one of `unbound_plan`,
`stale_plan`, `uncovered`, `selection_unknown`, `runner_unqualified`, `no_results`,
`inventory_missing`, `growth_unapproved`, `window_missing`, `interrupted`, `adapter_refused`),
`mode` (`observing`, `required`), `gateValid` (boolean or `null`), `candidate`, `tree`, `base`
(object IDs of one length), `timing` (`startedAt` ≤ `endedAt`), `counts` (`obligations`, `fresh`,
`reused`, `passed`, `failed`, `blocked`, each a count; `cases` a count or `null`; `fresh` + `reused`
≤ `obligations`, `passed` + `failed` + `blocked` = `obligations`), `plan` (`basePlan`, `scaffold`,
`approval` digests or `null`, `bound`). `passed` has reason `null`, a bound plan, no failed or
blocked obligation and at least one case; `failed` has a failed obligation. No free text, path or
raw identifier. Telemetry turns a refused or unknown-version result into a gap, never a zero.

## Verify result format, version 2

Version 2 of `verify-result` records only a checkout refusal. The verdict is `blocked` and the reason is `dirty_tree` or `dirty_tree_line_endings`. The plan is unbound with null scaffold and approval. Obligation counts are zero, cases are null and the gate is false in required mode or null in observing mode. The same identity and timing constraints apply. Other outcomes still use version 1.

## The contract store in job V (row M7.6f)

`checkContract` takes a version-2 head only as its package's authorized contract in the contract store
the base's configuration names ([the contract head note](config-v5-contract-head-v2.md)). Job V of
the merge queue run plans in a checkout that holds the group commit and no record, so that store is
not there. `installCarriedChain` makes it a throwaway store of V's checkout from the chain the
trusted planner P carried in its plan: the carried heads of the bound head's package must be that
package's authorized chain under the base's approvers with the bound head as the latest revision
(`chain_missing`, `chain_unauthorized` otherwise); a store without a tip gets them in revision order
through `storeContract`, a store with a tip is not written; and the store must read back exactly the
carried chain through `authorizedContract` (`chain_mismatch` otherwise). V refuses each of these as
`plan_unreadable` before it runs anything, and `checkContract` then runs unchanged on the store. It is
never pushed. The queue gate note says why the chain comes from P
([queue gate](queue-gate.md), "The contract chain travels with the plan").

## Threat model

External boundary, read exactly: configuration files of every version, every record of these
schemas read from disk or Git, adapter answers parsed from text, verify results read by telemetry.
In scope: an invalid or unknown-version record accepted; a version 1 to 3 configuration refused or
changed in meaning; this repository's configuration forced to version 4; a protocol that lets an
adapter call back into the core or pass arguments through; an interface that lets a domain package
import an adapter or the observer; a result format that carries free text, paths or raw identifiers.
Internal boundary, trusted: values handed between Temrax modules; hostile objects from own callers
are out of scope. Out of scope: later packages' content, performance.

Evidence: claim 8 pairs per kind and field, version 1 to 3 schema hashes and unchanged loads of
every configuration on the host, stub adapter and runner, a second review of the schema and loader
files, and a counter-test against an oracle written from the requirements, records and contract
texts alone.

**The queue run's history** (`@temrax/verify`, row M7.6b; [queue gate](queue-gate.md), "History,
retention and evidence import"). The record `history-index`, version 1, holds the repository, the kept
green runs by package and scaffold digest, and the record tips the writing run read. Each entry names
its package, scaffold, base plan, green record, the green record's finish time, every step with its
step record, the dispatch the record's receipt names and its cases (a test step's receipt total,
`null` for a step of another class), sorted by step, and the queue run (run ID and attempt) that
wrote it. Entries are strictly ascending by package, then scaffold digest, each
scaffold once; tips strictly ascending by ref, all commits of one object ID length; at most 8192
entries, so a full index stays within the 8 MiB of a verify record.

- `readHistory(manifest, files)` reads a donor's artifact exactly: the `ci-history-run` manifest,
  every file under the digest of its bytes and named by it, the index, and every entry bound to its
  records (the green record names the entry's scaffold, base plan and finish time and its steps; the
  scaffold binds what the green record binds; each step record is fresh and passed, of the green
  record's verify run and of the class the base plan gives its step, names the entry's dispatch, a
  dispatch of that step in that run, and for a test step shows the cases the entry names). Anything
  else refuses the whole history (`HistoryRefusal`) when it is read, and the run has no donor.
- `carriedBasis(history, basis)` and `readCarriedBasis(index, records)`: the basis P carries in its
  plan (an index of the chosen entries, with their scaffolds and base plans; an empty index for
  `first`; nothing for `missing` and `expired`), and V's exact reading of it, from which V chooses
  the same basis and the same growth history.
- `chooseBasis(history, package, plannedAt)`: the cases of the queue gate's table, by package; the
  retention is 90 days before `plannedAt`.
- `growthHistory(history, basis)`: the basis scaffolds and their green runs' cases (as the index
  names them), which the verification takes in place of the approval store and the journal:
  `first` gives no basis, `missing` and `expired` a missing basis, `foreign` the foreign basis.
- `nextHistory(donor, own, { repository, recordTips, now })`: the next index and its files. This
  run's own green run is kept only when the reader takes it back (every step fresh and of its plan
  class, every test step with its count).
- `checkStoreTips(git, recorded, current)`: `grown`, or `rewritten` with the ref and `tip_removed`,
  `not_descendant` or `entry_dropped`.
