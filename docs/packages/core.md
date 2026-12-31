For contributors and integrators reading `@temrax/core` internals. Most users install [`temrax`](../../packages/cli/README.md).

# P1 shared kernel

The root entry of `@temrax/core` exports restricted-access decisions, router result readers, external-format dispatch and environment-probe orchestration. It depends only on `@temrax/schema` at the workspace's exact version. See the [design](../design/core-p1.md) for the threat model and public outcomes.

## Restricted writer

Call `checkRestrictedAccess({operation, path}, {writeDirectories, keyFiles, gitMetadata})` with fully qualified paths and existing policy roots. The default filesystem adapter asks the OS for native real-path bytes and bigint identities. Input strings must contain only well-formed Unicode; native names must decode losslessly as UTF-8; unsupported names fail closed before any identity lookup on a decoded path. Supply a `PathFileSystem` to replay observations. `collectAccessEvidence` gathers a trusted in-process snapshot; `decideRestrictedAccess` is its pure decision step. Never accept such a snapshot from an untrusted process as authorization. No function performs the requested read or write. Refresh the check immediately before the operation; a consumer that needs atomic containment must supply it separately.

Both canonical and requested names are checked. Missing final Markdown files are allowed only when their real parent exists in a permitted directory. Directory links into an allowed root pass; links escaping it fail. Both the canonical target and the requested entry parent must be within allowed roots, so an outside final symlink cannot authorize replacement of the outside entry by save-by-rename. Request values are captured before asynchronous observations. Configured key identities and metadata identities prevent aliases from bypassing exclusions. Failures return the documented reason without exposing exception messages. The supported identity contract is a nonzero inode plus device from the OS. Qualification of an unusual filesystem belongs to its launcher.

## Boundaries and probes

`readResultMessage` passes original text directly to the existing schema reader. `readResultFile` reads bytes, refuses malformed UTF-8 and BOMs, then uses the same reader. Schema failures retain their schema reason; file access and encoding failures use `CoreRefusal`.

`decodeExternalFormat` requires a version observed in the artifact or current client session and exact registered decoder matching. The decoder validates its versioned schema and embedded marker. Registrations are trusted adapter code. Core's tests use the existing result schema; each provider adds its own actual recorded examples.

`runEnvironmentProbes(probes, clock)` runs each supplied probe in order, including later probes after a refusal. A client probe records its observed version. The probe's behavior determines success. A runner owns its deadlines and cleanup. Runtime schema checking of process responses belongs to the adapter before it returns its in-process value. There are no built-in client names, provider calls, processes, network requests, random operations or generated identifiers.

## Observation seams

`@temrax/core/observation` holds the shared-kernel side of observation, so telemetry adapters and the observer both depend on core and never on each other. `TelemetrySource` names an adapter, its version and its reading. A `versioned` source, for a record format Temrax writes itself, lists the exact external format versions it decodes; the caller observes the version first and decodes only a listed one. A `structure` source, for a client's own format (REQ-OBS-018), lists no version: it reads each line by a closed reading of its members, gives each event the client version of the line that wrote it as an attribute only, and names the members of each line outside the reading to the caller (`OutsideReading`, names, never values). The caller validates every returned line with `parseObserverEvent`, turning an unknown version of an own format, a decoder failure, a line outside a reading or a refused line into a `gap` event. `ObservationDestination` is the replaceable journal storage: `append(line)` and `lines()`, no update and no delete; the collector owns it and resumes after the last valid sequence. `observationSettings` and `observationNamespace` are described in the [configuration loader](../../packages/core/CONFIGURATION.md).

## Execution seams

`@temrax/core/execution` holds the shared-kernel side of execution, so resource adapters and `slots` both depend on core and never on each other; the entry layer supplies the adapters. See the [design note](../design/slot-contracts.md).

- `ResourceAdapter` (REQ-SLOTS-002): `provider`, `adapterVersion` and five operations. `lease(request)` answers `leased` with a lease identifier and the environment handed to the protected run, or `refused`. `release` (the holder's own end of a lease), `cancel` (ending work in progress for a holder) and `reap` (removing what a holder proven ended left, with or without a recorded lease) answer `ended` only when nothing of the lease remains, else `refused` or `unconfirmed`. `status` answers `available` and `leases`, each `null` when unknown, never `false` or empty. Every other answer carries one reason of `unavailable`, `deadline_passed`, `cancelled`, `conflict`, `invalid_settings`, `tool_failed` and `end_unconfirmed` (REQ-CORE-012).
- Answers from text: an adapter that learns a resource's state from a tool's output decodes it with `decodeExternalFormat` (an exactly observed, registered format version, whose decoder validates the text and is contract-tested against recorded samples), then maps decoded values to the answers by allow-list. Malformed text, an unknown version, a failing decoder or a value off the list never means success: `lease` answers `refused` with `tool_failed`, the ending operations `unconfirmed` with `end_unconfirmed`, `status` `null` fields. Slots release a lease or a hold only on `ended`. In-process answers are trusted; the run environment is never persisted.
- `SlotBackend`: the replaceable destination of slot state, `kind`, `read()` (the stored record text, `null` only when none was ever written, a throw for an unreadable one) and `compareAndSet(expected, next)` (writes only while the stored record equals `expected`, atomically against every other caller). Slots parse each record with `parseSlotState` from `@temrax/schema/slot-state` after reading and before writing.
- `executionSettings`, `bindResources` and `slotStateLocation` are described in the [configuration loader](../../packages/core/CONFIGURATION.md).

## Evidence seams

`@temrax/core/evidence` holds the shared-kernel side of verification evidence, so stack adapters and `verify` both depend on core and never on each other; the entry layer supplies the adapters and stores. See the [design note](../design/verify-contracts.md). `evidenceSettings(config)` returns the version-4 `evidence` section or, for versions 1 to 3, `evidenceDefaults` (see the [configuration loader](../../packages/core/CONFIGURATION.md)). The verify records it serves are read with `parseVerifyRecord` from `@temrax/schema/verify`.

- `StackTransport` and `stackAdapter(transport, tree)` (REQ-STACK-001, REQ-STACK-004): the five parts of a stack adapter as six calls over the `temrax-stack` protocol (`describe`, `layout`, `affected`, `steps`, `inventory`, `evidence`) for one bound tree. Each call writes the request with `stackRequestText`, hands it to the transport and reads the answer with `parseStackResponse`; it returns `answered` with the output, `refused` with the adapter's reason, or `invalid` with the reader's refusal code or `transport_failed`. Nothing but `answered` is a result: the caller blocks (selection `UNKNOWN`, the obligation `blocked`, no start without an inventory). The transport starts the adapter named in protected configuration from the installation with a fixed argument vector, writes the request to stdin and returns stdout only after the confirmed end with exit code 0, so the adapter can neither call back nor receive request data as arguments. `identifyStep` gives an adapter's step draft its identity. A `steps` answer may carry a `listing` per step, a command that lists the step's executable cases without running them: the core runs it through the supervisor like any command and passes its report to `inventory(steps, reports)`; an adapter that cannot list a step answers `not_listable` for it.
- `RunnerPlugin` (REQ-STACK-006): `runner`, `runnerVersion`, `qualify(step)` (`qualified`, or `blocked` with `runner_unqualified`, `capture_unproven` or `window_required`) and `evidence(report, step, exit)` (cases, files, capture fingerprint, images), implemented inside an adapter process; its answers reach the core only through the protocol.
- `MarkerStore` (REQ-VCS-007): `kind`, `read()` (the marker record text, `null` only when none was ever written, a throw for an unreadable one) and `compareAndSet(expected, next)`, atomic against every other caller; records are read with `parseVerifyRecord(text, 'marker')`.
- `EvidenceStore` (REQ-VERIFY-018): `destination` (`local` or `ci-artifact`), `put(bytes)` returning the SHA-256 and `get(digest)` returning the bytes or `null`; no update, no delete. `writeEvidence` refuses a store that returns another digest, `readEvidence` refuses an invalid digest and re-hashes what it reads (`EvidenceRefusal` with `invalid_digest` or `digest_mismatch`).

Core's tests run a stub stack adapter as a child process over stdio, a stub runner, and stub marker and evidence stores against these interfaces.

## Governance store seam & shared helpers

`@temrax/core/governance-store` defines the `GovernanceStore` and `StoredGovernanceRecord` contract shared by `@temrax/review` and `@temrax/verify`. The root entry `@temrax/core` also exports `removeEntry`, `ghCommand`, `ghEnvironment`, `classifyGhFailure` and `classifyGhResult`.

## Command memory

`inCommand(run)` gives one run of a command a memory of its own; `temrax` opens it around every
command except `ui`. Within it `once(kind, key, read, isFound)` reads a question once: `lasting`
answers name full object IDs, `live` ones are refs, settings and history between commits.
`whileChanging(work)` and `dropLive()` end the live answers: at every write of Temrax to refs,
settings or worktrees, at every command of the project, and right before a decision, a merge and a
push. `HEAD`, the working tree, the index, a missing object and a failure are never remembered.

## CI seam

`@temrax/core/ci` holds the provider-neutral `CiAdapter` (REQ-VCS-008; see the [design note](../design/ci-github-actions.md)): `dispatch(head, obligations)` starts one CI run for verify step IDs at a commit and returns the `ci-dispatch` record the caller keeps; `collect(dispatch, store)` observes that run once and returns `pending` (no run found yet, or not ended) or `completed` with every dispatched obligation once (`passed`, `failed`, or `blocked` with a `CiBlockedReason`) and `green` only for a run that concluded with success and whose every obligation passed with evidence; the accepted evidence is written to `store`. A refused call throws `CiRefusal` with a fixed code and stores nothing. The records are read with `parseCiRecord` from `@temrax/schema/ci`; `@temrax/ci-github-actions` implements the seam for GitHub Actions.

## VCS seam

`@temrax/core/vcs` holds the VCS contract and the commit-status `Ci` contract with their refusal class `AdapterRefusal` (REQ-VCS-001; see the [design note](../design/vcs-contracts.md)). Domain packages take an `Adapters` value or a `Vcs` as a parameter; the entry layer and the bench supply the adapter. `merge({ id, base, head, tree })` merges or enqueues exactly the bound states and answers `{ outcome: 'merged' | 'enqueued', pull }`; a request whose base, head or tree differs is refused with `base_mismatch`, `head_mismatch` or `tree_mismatch`, and a moved target with `stale_base`. `@temrax/vcs-local` implements the contract for the bench, with or without a merge queue. On GitHub, `merge` enqueues the expected head. A single-user gate without a queue can select `fastForward` to move the default branch from the verified base to the checked head. Where the rules of the branch do not allow that, it answers `{ outcome: 'verified', pull, target, methods }` and changes nothing. `isReviewReport` is the report form every adapter takes, and `ReportStore` the port of an adapter that keeps reports locally.

## Project files

`@temrax/core/project-files` holds what stack and runner adapters share without importing each
other (dependency table row 3): `isInside(root, target, paths?)` (strictly below the root in the
platform's path relation; another drive or share and any climb are outside),
`findPackageBin(root, name, bin, { carried? })` (the launcher of a package Node's resolver finds
from the project's root: manifest and launcher really inside the checkout, the launcher a regular
file, and with `carried`, the default, a path the step argument grammar carries),
`readProjectManifest(root)` (`package.json` as npm and pnpm read it, `null` when broken) and
`dependsOn(manifest, name)` (`null` for a dependency field that is not an object or an entry
that is not a version string). The core's
tool resolution can use `findPackageBin` without `carried` for a launcher below a scoped package;
with `folder` it resolves a workspace member's own tool (the package's path inside the member, the
launcher relative to it, the real files inside the checkout). It also exports `checkoutOf`,
`scriptsName` and `programOnPath` (which skips project checkouts and `node_modules` directories
except global launchers whose `<prefix>/bin` symlinks into `<prefix>/lib/node_modules`).

## Workspaces

`@temrax/core/workspaces` reads a project's workspace declaration in a fixed literal form and never
evaluates it: `readWorkspaces(root)` answers `none`, the member folders (`found`, with the source
`pnpm-workspace.yaml` or `package.json`) or `unknown` with a reason; `readDeclarations(root, name)`
answers whether the root and which members declare a package, read in every manifest or not at
all. The form is in [the runner note](../design/stack-runners.md).

## Acceptance map

| Requirements                             | Evidence                                                                                                                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-CORE-001, REQ-CORE-008               | Existing compiler-backed direction test: core imports only schema; forbidden direction fixture still fails.                                                                     |
| REQ-CORE-002, REQ-CORE-003, REQ-CORE-004 | Claim 8 twins at both result readers: supported, malformed, invalid, unknown version, exact decimal tokens; old result examples still read.                                     |
| REQ-CORE-009                             | Serialized native access observations and Windows evidence replay; fixed probe clock/runner trace replays identically without external effects.                                 |
| REQ-CORE-010                             | Observed qualified/unqualified client twins; all completed probes report in input order after failures. CLI and real client qualification follow downstream.                    |
| REQ-CORE-011                             | Exact external version dispatch for own formats, refused unknown version before decoder use, embedded schema marker validation; client formats read by structure (REQ-OBS-018). |
| REQ-CORE-013                             | Native allowed/blocked paths, directory links/junctions, hard links, configured key/metadata identity aliases, canonical Markdown names, denied lookups and missing leaves.     |

File symlink tests run on POSIX; Windows uses directory junctions without requiring file-symlink privileges. The package's packing test installs core and schema tarballs into an offline temporary consumer and checks JavaScript, declarations and runtime schema validation. All test files live under each test's own temporary directory.
