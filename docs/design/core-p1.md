# P1 core interfaces

`@temrax/core` depends only on `@temrax/schema`. It supplies restricted access, router result readers, external-format dispatch and probe orchestration. Configuration loading, transports, containment and CLI wiring are separate increments. Implementation is new; no external dependency is added.

## Restricted access

`checkRestrictedAccess(request, policy, filesystem)` gathers facts and passes them to pure `decideRestrictedAccess(evidence)`. Requests contain an operation (`read` or `write`) and absolute path. Policy names existing write directories, key files and Git metadata locations. `PathFileSystem` records `posix` or `win32` flavour and exposes realpath/lstat/stat. Every lookup returns `{status:'found', value:T}`, `{status:'not_found'}` (ENOENT only), or `{status:'failed'}`. Native realpath uses `realpath.native`; stat uses `{bigint:true}`. Facts contain kind plus decimal-string device, inode and link count, preserving all bits for replay. Zero inode or unusable facts refuse. Evidence records canonical target and ancestor facts and resolved policy identities. Membership compares device/inode pairs, never string prefixes.

Accept POSIX absolute paths or fully qualified Windows drive/UNC paths, selected by recorded flavour; refuse drive-relative/root-relative paths and device namespaces. Refuse dot segments, colon outside a drive root, trailing dot/space, control characters and reserved leaves CON/PRN/AUX/NUL/COM1-9/LPT1-9 with optional extensions. Apply fixed ASCII case folding for all exclusion/suffix checks, independently of host locale. Evaluate requested and native-resolved names. Reads exclude `.env*`, `*.key`, `*.pem`, `id_*`, any `.git` segment, configured key identities and configured metadata identities/descendants. Writes additionally require a regular file or missing final leaf, `.md` on both names, an allowed ancestor and no multiple hard links. Only final-name lstat ENOENT beneath an existing resolved parent admits creation; dangling links, denied access and missing intermediate directories refuse.

Return `{allowed:true}` or `{allowed:false, reason:AccessReason}`; reasons are `invalid_request`, `invalid_path`, `policy_unresolved`, `path_unresolved`, `key_file`, `git_metadata`, `not_regular_file`, `not_markdown`, `multiple_links`, `outside_write_directories`. Collection failures return a refusal; the decision never throws for an ordinary policy denial. The snapshot authorizes no syscall: consumers refresh it immediately before acting.

## Router boundaries and replay

`readResultMessage(text)` and `readResultFile(path, reader)` return the existing schema `Result` or throw its `ResultRefusal`. File readers return bytes; decode UTF-8 fatally and reject a leading BOM. I/O and decoding failures throw `CoreRefusal` with `file_read_failed` or `invalid_encoding`. Never stringify, normalize or preparse text before `parseResult`. Schema owns all schema versions and validation.

`decodeExternalFormat(observation, text, formats)` compares version strings exactly, with no ranges or normalization. Observation is a trusted adapter's version from the artifact or same client session, never a configured guess. Each decoder must validate its schema and any embedded version marker; core tests this with the existing result schema. Unknown versions throw `CoreRefusal('unsupported_external_version')` before any decoder runs. Provider-specific formats/examples belong with their adapters.

`runEnvironmentProbes(probes, capabilities, clock)` runs sequentially in configured order. Each probe has id, context, client, injected `observeVersion()` and `run(observedVersion)`. Observe the installed version first, compare the exact client/version pair with the trusted matrix, then run only if qualified. Read the clock once before observation and once after completion for every probe. Reports contain id, context, client, observed version (or null), start/end readings, status (`passed` or `blocked`) and reason (null or `version_observation_failed`, `unqualified_client`, `probe_failed`, `probe_exception`). Exceptions expose no messages/stacks. Each completed probe yields one report; later probes continue after failures.

Filesystem calls, clock and adapter callbacks are the replay seams. Process/network/model effects belong exclusively to injected adapters; core starts none and generates no random value or identifier. Fixed observations replay across hosts without processes, network or models.

## Scope and acceptance

In scope: accidental writes outside job directories, invalid boundary input, non-replayable behavior. Out of scope: OS sandboxing, privilege separation, deliberate hostile workloads and concurrent filesystem replacement. The rule decides and reports; it does not contain workloads.

Evidence: native link/path case pairs; valid/invalid/unknown-version twins at message and file readers; external dispatch; qualified/unqualified observed clients; deterministic probe replay; old schema fixtures; dependency directions; packed core/schema imports. Existing schema validation is unchanged, but integration receives a second protective review and an independently authored oracle. Shared edits: delivery row and lockfile. This serves REQ-CORE-001 through REQ-CORE-004, REQ-CORE-008 through REQ-CORE-011 and REQ-CORE-013 at their P1 seams; actual CLI/provider qualification remains downstream.
