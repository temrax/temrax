# P1 core interfaces

`@temrax/core` depends only on `@temrax/schema`. It provides shared restricted-access decisions, router result readers, external-format dispatch and environment-probe orchestration. Configuration loading is a separate package increment; provider transports, process containment and the CLI remain their consumers' work. No new external dependency is needed.

## Access decisions

`checkRestrictedAccess(request, policy, filesystem)` collects operating-system facts, then calls pure `decideRestrictedAccess(evidence)`. Requests name an absolute path and `read` or `write`. Policy names existing write directories, key files and Git metadata locations. The filesystem seam supplies realpath, lstat and stat; the native adapter uses Node. Evidence records resolved paths and device/inode identities for the target and its ancestors. Directory membership compares identities, never string prefixes or lowercased paths. Resolve policy roots too. Missing or ambiguous evidence refuses with a stable reason. A missing final file is writable only beneath an existing resolved parent; dangling links and missing intermediate directories refuse.

Reads are allowed except key names (`.env*`, `*.key`, `*.pem`, `id_*`), configured key identities and Git metadata (a `.git` segment or configured metadata identity). Apply these exclusions to both requested and resolved paths. Writes require a regular file or missing leaf, a `.md` suffix on both requested and resolved names, and a permitted ancestor. Exclusions take precedence. Existing multiply linked files refuse writes. Directory writes, alternate streams and ambiguous portable leaf names refuse. A link into an allowed directory may pass; a link escaping it fails. The decision authorizes no syscall and must be refreshed immediately before a consumer's operation.

## Router boundaries and replay

`readResultMessage(text)` and `readResultFile(path, reader)` always call the existing `parseResult`; the schema package owns versions, runtime checks and structured schema refusals. File failures have a structured core reason. No duplicate schema or static-type bypass is introduced.

`decodeExternalFormat(version, text, formats)` selects an explicitly registered exact version before invoking its schema-validating decoder; unknown versions block without decoding. Registrations are trusted in-process adapters, responsible for their schemas and recorded contract examples. P1 core tests this dispatch with the existing result schema; provider-specific samples arrive with their adapters.

`runEnvironmentProbes(probes, capabilities, clock)` reports every configured probe independently. An exact client/version qualification is required before invoking its injected runner; an unknown client/version blocks that probe. Success, explicit failure and exceptions produce structured reports. Time is injected. Filesystem reads and path observations are injected. Process, network and model effects enter only through supplied probe runners/format decoders; core starts none. Core has no random operation or generated identifier. A replay supplies fixed clock readings, filesystem facts and runner responses without a process, network or model.

## Scope and evidence

In scope: accidental writes outside job directories, acceptance of invalid boundary content, and behavior that cannot be replayed. Out of scope: OS sandboxing, privilege separation and workloads deliberately attacking Temrax. This is a decision rule, not containment; concurrent filesystem replacement is outside this snapshot contract.

Acceptance covers allowed/blocked path twins (native links and identity aliases included), valid/invalid/unknown-version result boundaries, exact-version dispatch, all-probe reporting, unqualified clients, deterministic replay, unchanged older schema examples, the dependency-direction test and packed public exports. Schema validation is reused without modification; the integration still receives a second protective review and an independent expected-decision table. Shared edits are limited to the package's delivery row and the lockfile. REQ-CORE-001 through REQ-CORE-004, REQ-CORE-008 through REQ-CORE-011 and REQ-CORE-013 are served at these P1 seams; actual CLI and provider qualification remain downstream acceptance.
