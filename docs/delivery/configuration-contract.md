# Configuration contract (M1.5)

Version 2 (M2.1) adds the `observation` section and reserves the credential name prefix `TEMRAX_OBS_` for observation variables; version 1 and its reader stay unchanged. Version 3 (M3.1) adds the `execution` section (slot parameters and named resources) and keeps every version-2 rule; versions 1 and 2 and their readers stay unchanged. Version 4 (M4.2) adds the `evidence` section (unknown-input policy, growth threshold, effect level, approval and marker refs, aggregate-run recommendation, evidence store destination, stack adapter and its required check kinds) and keeps every version-3 rule; versions 1 to 3 and their readers stay unchanged. The [loader](../../packages/core/CONFIGURATION.md) describes how the versions coexist.

The schema lives in `@temrax/schema`; `@temrax/core/config` loads it. Version 1 is frozen: any change to accepted instances or field meaning requires a new integer version and retention of the old reader and fixtures, as for the result contract.

## Context ownership

| Context            | Section and v1 scope                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routing            | `router` (route, role assignments, budget, timeout, effect level), `models` (named profiles), `credentials` (names only), `security` (exclusions, secret patterns, read profile) |
| Evidence           | `evidence`, refused in versions 1 to 3; opened in version 4 (`verify`, `git`, `collection`, `store`, `stack`)                                                                    |
| Review             | `review`, reserved and refused until its phase                                                                                                                                   |
| Merge governance   | `mergeGovernance`, reserved and refused until its phase                                                                                                                          |
| Observation        | `observation`, refused in version 1; opened in version 2 (destination, namespace, free text, paths, predicate)                                                                   |
| Delivery procedure | `delivery`, stage records only; procedure rendering waits for its phase                                                                                                          |
| Execution          | `execution`, refused in versions 1 and 2; opened in version 3 (slot parameters, state folder, resources `none` and `postgres-docker`)                                            |
| Evaluation         | `evaluation`, reserved and refused until its phase                                                                                                                               |
| Pricing            | `pricing`, reserved and refused until its phase                                                                                                                                  |

Each implemented section has its own schema definition. Future sections are explicit false schemas, never free-form extension bags. A router-only document needs no other context. All objects are closed, including nested objects; unknown sections, keys and versions refuse the entire input. Repeated keys at any depth refuse the document before merging, including repeated security fields. The closed schemas also refuse `__proto__` and `constructor` keys.

## Layers and trust

P1 applies package defaults (1), protected project configuration (3), then per-run overrides (5). Objects merge recursively; arrays replace completely, scalars replace, omission inherits, and null never deletes. Each supplied document carries `schemaVersion` and is checked before merging, so an invalid lower layer cannot be hidden by an override. Validate the merged result again, including profile and credential references. Procedure-package and project-overlay layers (2 and 4) are unsupported in P1.

The loader requires an explicit source: a trusted installation directory or a repository plus full immutable base commit. It reads only `temrax.config.json`; the Git source reads the blob at that commit, never the working tree. There is no candidate source or implicit cwd search. The trusted launcher is responsible for selecting the installation/base; a caller-supplied label alone is not proof of trust. Run overrides may change only router route, assignments, budget and timeout. They cannot change security, credentials, model definitions, effect levels or stages. Defaults grant no credential, model or read permission. Filesystem and Git reads have explicit injectable seams.

## Secrets and stages

`credentials.names` contains provider/name records whose names match `TEMRAX_[A-Z][A-Z0-9_]*`. Values and credential storage are absent. Named models reference these names, never their contents. Every layer is scanned for fixed recognizable token/private-key/credential-URL shapes; effective `security.secretPatterns` additionally scan all layers. Patterns must compile, and refusals contain codes and layer identifiers, never input values. Pattern matching does not claim to detect arbitrary secrets. The router consumes `security.exclude`, `security.secretPatterns` and `security.readProfile`; this package does not implement data release.

A control's `effectLevel` is `observing` or `required`; the router defaults to `observing`. It only tells consuming components whether the recorded control outcome is binding. It never weakens data release, credential checks, configuration validation or fail-closed refusal; these apply equally at both levels. Optional `delivery.stages` records component, stage (`built`, `accepted`, `observing`, `required`, `suspended`), date, evidence reference and decision reference. These are records, not commands to change a stage or pin. This package changes neither the project's stage nor its pin.

## Threat model and evidence

In scope: using invalid or unknown-version configuration; secret-shaped content in configuration; surprising layer precedence; silently ignored sections or keys; candidate configuration entering protective decisions. Out of scope: resisting a local user who deliberately edits trusted configuration, and credential storage. Claim 8 case pairs cover acceptance/refusal, exact numeric tokens, unknown fields, secret-shaped values and retained v1 examples. A precedence table and an independently specified counter-test cover merge and trust boundaries. Required evidence is local checks, CI at the reviewed head, cross-family design and implementation reviews, and a second protective review. No dependency is added beyond the internal schema dependency.
