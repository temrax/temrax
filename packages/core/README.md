# P1 shared kernel

The root entry of `@temrax/core` exports restricted-access decisions, router result readers, external-format dispatch and environment-probe orchestration. It depends only on `@temrax/schema` at the workspace's exact version. See the [design](../../docs/design/core-p1.md) for the threat model and public outcomes.

## Restricted writer

Call `checkRestrictedAccess({operation, path}, {writeDirectories, keyFiles, gitMetadata})` with fully qualified paths and existing policy roots. The default filesystem adapter asks the OS for native real-path bytes and bigint identities. Input strings must contain only well-formed Unicode; native names must decode losslessly as UTF-8; unsupported names fail closed before any identity lookup on a decoded path. Supply a `PathFileSystem` to replay observations. `collectAccessEvidence` gathers a trusted in-process snapshot; `decideRestrictedAccess` is its pure decision step. Never accept such a snapshot from an untrusted process as authorization. No function performs the requested read or write. Refresh the check immediately before the operation; a consumer that needs atomic containment must supply it separately.

Both canonical and requested names are checked. Missing final Markdown files are allowed only when their real parent exists in a permitted directory. Directory links into an allowed root pass; links escaping it fail. Both the canonical target and the requested entry parent must be within allowed roots, so an outside final symlink cannot authorize replacement of the outside entry by save-by-rename. Request values are captured before asynchronous observations. Configured key identities and metadata identities prevent aliases from bypassing exclusions. Failures return the documented reason without exposing exception messages. The supported identity contract is a nonzero inode plus device from the OS. Qualification of an unusual filesystem belongs to its launcher.

## Boundaries and probes

`readResultMessage` passes original text directly to the existing schema reader. `readResultFile` reads bytes, refuses malformed UTF-8 and BOMs, then uses the same reader. Schema failures retain their schema reason; file access and encoding failures use `CoreRefusal`.

`decodeExternalFormat` requires a version observed in the artifact or current client session and exact registered decoder matching. The decoder validates its versioned schema and embedded marker. Registrations are trusted adapter code. Core's tests use the existing result schema; each provider adds its own actual recorded examples.

`runEnvironmentProbes` observes, qualifies and runs each supplied probe sequentially, including later probes after a refusal. Pass a trusted exact client/version capability list and a clock. A runner owns its deadlines and cleanup. Runtime schema checking of process responses belongs to the adapter before it returns its in-process value. There are no built-in client names, provider calls, processes, network requests, random operations or generated identifiers.

## Observation seams

`@temrax/core/observation` holds the shared-kernel side of observation, so telemetry adapters and the observer both depend on core and never on each other. `TelemetrySource` names an adapter, its version and the exact external format versions it decodes; the caller observes the version first, decodes only a listed one and validates every returned line with `parseObserverEvent`, turning an unknown version, a decoder failure or a refused line into a `gap` event. `ObservationDestination` is the replaceable journal storage: `append(line)` and `lines()`, no update and no delete; the collector owns it and resumes after the last valid sequence. `observationSettings` and `observationNamespace` are described in the [configuration loader](CONFIGURATION.md).

## Acceptance map

| Requirements                             | Evidence                                                                                                                                                                    |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-CORE-001, REQ-CORE-008               | Existing compiler-backed direction test: core imports only schema; forbidden direction fixture still fails.                                                                 |
| REQ-CORE-002, REQ-CORE-003, REQ-CORE-004 | Claim 8 twins at both result readers: supported, malformed, invalid, unknown version, exact decimal tokens; old result examples still read.                                 |
| REQ-CORE-009                             | Serialized native access observations and Windows evidence replay; fixed probe clock/runner trace replays identically without external effects.                             |
| REQ-CORE-010                             | Observed qualified/unqualified client twins; all completed probes report in input order after failures. CLI and real client qualification follow downstream.                |
| REQ-CORE-011                             | Exact external version dispatch, refused unknown version before decoder use, and embedded schema marker validation. Actual provider recordings follow downstream.           |
| REQ-CORE-013                             | Native allowed/blocked paths, directory links/junctions, hard links, configured key/metadata identity aliases, canonical Markdown names, denied lookups and missing leaves. |

File symlink tests run on POSIX; Windows uses directory junctions without requiring file-symlink privileges. The package's packing test installs core and schema tarballs into an offline temporary consumer and checks JavaScript, declarations and runtime schema validation. All test files live under each test's own temporary directory.
