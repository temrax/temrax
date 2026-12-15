# P1 core interfaces

`@temrax/core` depends only on `@temrax/schema`. It supplies restricted access, router result readers, external-format dispatch and probe orchestration. Configuration loading, transports, containment and CLI wiring are separate increments. Implementation is new; no external dependency is added.

## Restricted access

`checkRestrictedAccess(request, policy, filesystem)` gathers facts and passes them to pure `decideRestrictedAccess(evidence)`. Copy request values before the first asynchronous lookup. Requests contain an operation (`read` or `write`) and absolute path. Policy names existing write directories, key files and Git metadata locations. `PathFileSystem` records `posix` or `win32` flavour and exposes realpath/lstat/stat. Every lookup returns `{status:'found', value:T}`, `{status:'not_found'}` (ENOENT only), or `{status:'failed'}`. The shared path-encoding contract rejects ill-formed Unicode in every request and policy path before native conversion. Native realpath requests bytes from `realpath.native` and decodes UTF-8 fatally without BOM removal; an unrepresentable native name yields `failed`, never a replacement-character path. Stat uses `{bigint:true}`. Facts contain kind plus decimal-string device, inode and link count, preserving all bits for replay. Zero inode or unusable facts refuse. Evidence records canonical target and ancestor facts and resolved policy identities. Membership compares device/inode pairs, never string prefixes.

Accept POSIX absolute paths or fully qualified Windows drive/UNC paths, selected by recorded flavour; refuse drive-relative/root-relative paths and device namespaces. Refuse dot segments, colon outside a drive root, trailing dot/space, control characters and reserved leaves CON/PRN/AUX/NUL/COM1-9/LPT1-9 with optional extensions. Apply fixed ASCII case folding for all exclusion/suffix checks, independently of host locale. Evaluate requested and native-resolved names. Reads exclude `.env*`, `*.key`, `*.pem`, `id_*`, any `.git` segment, configured key identities and configured metadata identities/descendants. Writes additionally require a regular file or missing final leaf, `.md` on both names, allowed ancestors for both the canonical target and the resolved parent of the requested entry, and no multiple hard links. Entry-parent names and identities also participate in exclusions. This covers content writes and save-by-rename alike. Only final-name lstat ENOENT beneath an existing resolved parent admits creation; dangling links, denied access and missing intermediate directories refuse.

Return `{allowed:true}` or `{allowed:false, reason:AccessReason}`; reasons are `invalid_request`, `invalid_path`, `policy_unresolved`, `path_unresolved`, `key_file`, `git_metadata`, `not_regular_file`, `not_markdown`, `multiple_links`, `outside_write_directories`. Collection failures return a refusal; the decision never throws for an ordinary policy denial. The snapshot authorizes no syscall: consumers refresh it immediately before acting.

## Router boundaries and replay

`readResultMessage(text)` and `readResultFile(path, reader)` return the existing schema `Result` or throw its `ResultRefusal`. File readers return bytes; decode UTF-8 fatally and reject a leading BOM. I/O and decoding failures throw `CoreRefusal` with `file_read_failed` or `invalid_encoding`. Never stringify, normalize or preparse text before `parseResult`. Schema owns all schema versions and validation.

`decodeExternalFormat(observation, text, formats)` compares version strings exactly, with no ranges or normalization. Observation is a trusted adapter's version from the artifact or same client session, never a configured guess. Each decoder must validate its schema and any embedded version marker; core tests this with the existing result schema. Unknown versions throw `CoreRefusal('unsupported_external_version')` before any decoder runs. Provider-specific formats/examples belong with their adapters.

`runEnvironmentProbes(probes, clock)` executes each context's probe in order. The report retains the observed client version. The probe receives no version input. A client that gives no usable response still fails with `version_observation_failed`. Probe failures and exceptions keep their reason codes and omit exception text. Later probes still run.

## Doctor contexts

`doctor` adds `environmentProbes` to its JSON report. Each row names the context and probe, reports `passed` or `failed` and carries the failure reason or null. It uses the execution, routing, verification, review and platform observations already made in this run, including a launcher refusal for a requested client. Optional checks that were never requested stay in `checks`. Doctor also resolves the configured observation namespace and checks availability of the configured stack adapter.

The router checks the launcher's full read qualification before a job. Recording the client version starts no profile probe.

If either the installation or the verification base selects team mode, doctor needs platform evidence (REQ-TEAM-003). Without it, doctor reports `settings_required`. The gate and doctor use the same [target capabilities](vcs-contracts.md#target-capabilities) to choose a queue or a serialized merge. Serialization requires a sole writer and a conditional update.

- On GitHub, `--vcs github --gh <file> --repository-name <owner/name>` reads [active branch rules](vcs-github.md#the-settings-check-of-temrax-doctor) once for the required workflow, direct publication and queue. An unreadable answer blocks the check. GitHub offers no substitute. In team mode only `team.merge-path` reports `queue_missing`. In single-user mode the optional settings check keeps all its findings.
- On the single-user bench, `--vcs local --repository <bare> --pull-request <number>` supplies the local target for team emulation. The local gate and sole writer apply only to this emulation. Without an emulated queue the adapter offers a serialized merge. Selecting `local` alone supplies no evidence.

Filesystem calls, clock and adapter callbacks are the replay seams. Process/network/model effects belong exclusively to injected adapters; core starts none and generates no random value or identifier. Fixed observations replay across hosts without processes, network or models.

## Scope and acceptance

In scope: accidental writes outside job directories, invalid boundary input, non-replayable behavior. Out of scope: OS sandboxing, privilege separation, deliberate hostile workloads and concurrent filesystem replacement. The rule decides and reports; it does not contain workloads.

Evidence: native link/path case pairs; valid/invalid/unknown-version twins at message and file readers; external dispatch; observed client versions and failed probes; deterministic probe replay; old schema fixtures; dependency directions; packed core/schema imports. Existing schema validation is unchanged, but integration receives a second protective review and an independently authored oracle. Shared edits: delivery row and lockfile. This serves REQ-CORE-001 through REQ-CORE-004, REQ-CORE-008 through REQ-CORE-011 and REQ-CORE-013 at their P1 seams; actual CLI/provider qualification remains downstream.
