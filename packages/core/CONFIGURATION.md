# Configuration loader

Import `loadConfig`, `resolveConfig` and `ConfigRefusal` from `@temrax/core/config`. The loader serves the standalone router without a procedure package. It uses the versioned reader at `@temrax/schema/config` and the published schemas `@temrax/schema/config-v1.schema.json`, `config-v2.schema.json`, `config-v3.schema.json`, `config-v4.schema.json`, `config-v5.schema.json` and `config-v6.schema.json`. The documented [example](../../docs/examples/temrax.config.json) contains invented identifiers and an unroutable example endpoint; it is not this repository's active configuration.

```ts
import { loadConfig } from '@temrax/core/config';

const config = await loadConfig({
  source: {
    kind: 'base',
    repository: trustedRepository,
    commit: trustedBaseCommit,
    gitExecutable: trustedGitExecutable,
  },
  override: JSON.stringify({ schemaVersion: 1, router: { maxBudgetUsd: 2 } }),
});
```

The entry layer must obtain the repository and full commit from its protected base selection, or supply `{ kind: 'installation', directory: trustedInstallation }`. These directories must be fully qualified; on Windows a path rooted only at a separator is refused. Base sources also require the fully qualified Git executable selected by the trusted launcher, outside candidate control. Git never resolves a program name from the candidate working directory or PATH. Repository/object selectors inherited through Git environment variables are removed, global/system Git configuration is disabled, and lazy fetching is disabled. Git must resolve the supplied commit to exactly the same full object ID, including in SHA-256 repositories. A commit supplied by an attacker is not made trustworthy by calling it `base`. The loader has no candidate source and never searches the working directory. A base read disables Git replacement refs, requires a commit object and reads a regular-file blob at `temrax.config.json`. Missing files and source failures refuse; UTF-8 must be valid and a byte-order mark is refused. No credential file is read and no environment variable is resolved.

`resolveConfig({ project?, override? })` is the pure boundary for replay and callers that already hold trusted text. The optional reader argument of `loadConfig` injects source I/O for deterministic tests. Both are trusted application seams, not facilities for passing candidate configuration. Run overrides arrive as JSON text in the launcher's call, never through an implicit file read.

## Precedence

| Layer | Source               | Absent value      | Supplied value                                                                                                                   |
| ----- | -------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Packaged defaults    | Complete baseline | Route `api-first`, budget `0` USD, timeout `1800000` ms, effect `observing`, empty assignments/models/credentials/security lists |
| 3     | Trusted project text | Inherit layer 1   | Recursively merge objects; replace scalars and entire arrays                                                                     |
| 5     | Trusted per-run text | Inherit layer 3   | Only router `route`, `assignments`, `maxBudgetUsd`, `timeoutMs` and `readConfinement` may change                                 |

Zero is a value, null is invalid, and every document requires `schemaVersion`. Layers 2 and 4 are unsupported. Every supplied layer is validated before merging, then the result is validated again. An invalid lower layer cannot disappear under an override. Final assignments must name existing model profiles; each model's optional credential name must match a configured provider/name record. Arrays are replaced, not appended. The packaged security lists are empty; fixed secret recognizers apply independently of those lists.

`maxBudgetUsd` is a nonnegative number of US dollars up to the largest safe integer. `timeoutMs` is a positive integer number of milliseconds, at most 2147483647. Exact decimal tokens are checked before conversion to JavaScript numbers. The consumer enforces budgets and timeouts. The accepted routes are `api-first` and `subscription-only`. Profile selection, transport and actual credential storage belong to the router packages. Version 4 may also state `readConfinement` (`strict` or `non-strict`: the read confinement profile of the CLI review channels) and `qualificationMaxAgeDays` (an integer from 1 to 365: how long a remembered qualification of `strict` holds); no version fills them in, and absent they mean `strict` and 7 days (`routerReadDefaults`). A per-run override may set `readConfinement`; only a version-4 project accepts it, since the field means nothing in versions 1 to 3.

The effect level only tells consumers whether the recorded control outcome is binding. It never disables configuration validation, data release, credential checks or refusal. A stage record is descriptive and does not authorize or perform a stage change.

## Versions, observation and execution

Each layer is read by its own exact version (1 to 11). The project layer decides the effective version and so the meaning; without a project layer it is 1. A per-run override of any version may change only the router fields above, which mean the same in all of them (any other key, even an empty section, refuses `protected_override`), so the CLI's version-1 override works beside a version-2, version-3 or version-4 project. A version-1 result is unchanged: it has no `observation` key. A version-2, version-3 or version-4 result always has a complete `observation` section: `observationDefaults` (destination `file`, namespace `observation`, free text off, paths `pseudonymize`, predicate `default`) merged below the project's fields. Overrides cannot change it.

`@temrax/core/observation` exports `observationSettings(config)`, which returns the section of versions 2 to 4 or, for version 1, the defaults (refusing `invalid_reference` when a configured credential name begins with `TEMRAX_OBS_`), and `observationNamespace(settings)`, the declaration verification excludes: refs below `refs/temrax/<namespace>/`, repository files below `.temrax/<namespace>/`, variables beginning with `TEMRAX_OBS_<NAMESPACE>_` (the namespace in upper case, hyphens as underscores), and one location per stream (`operational/` and `evaluation/` below each root).

The pinned router reads `temrax.config.json` at the review base. Choose a tool commit whose configuration reader supports that version. See [the stage plan](../../docs/delivery/self-hosting.md#stage-plan) for the active controls.

A version-3 or version-4 result also always has a complete `execution` section: `executionDefaults` (load 2, lanes 1, exclusive window offered, acquisition deadline 14400000, runtime limit 3600000, report interval 60000, cancel wait 120000, state folder `default`, no resources) merged below the project's fields; the resource list is replaced as a whole, like every array. Version-1 and version-2 results have no `execution` key. Overrides cannot change it. The effective result checks that `lanes` does not exceed `load`, so a project that raises `lanes` alone above the default load is refused `invalid_document` for layer `effective`. This repository sets one load slot for pinned reviews in the state folder `pinned-review`.

`@temrax/core/execution` exports `executionSettings(config)`, which returns the section of version 3 or 4 or, for versions 1 and 2, `executionDefaults`; `bindResources(settings, adapters)`, which pairs each configured resource with the supplied adapter of its provider and refuses `invalid_reference` for a provider without one; and `slotStateLocation(stateRoot, stateDir)`, the folder `<stateRoot>/execution/<stateDir>` of the slot-state records, which refuses `invalid_document` for a name outside the `stateDir` pattern.

A version-4 result also always has a complete `evidence` section: `evidenceDefaults` (unknown inputs `broad`, growth approval above 20 percent, effect level `observing`, approval ref `refs/temrax/approvals`, marker ref `refs/temrax/marker`, aggregate run recommended after 10 merges, evidence store `local`, stack adapter `node`; `stack.checks` stays absent unless the project names it, which requires no check kind) merged below the project's fields. Versions 1 to 3 have no `evidence` key, and overrides cannot change it. The effective result checks that the approval ref, the marker ref and the observation namespace's ref root `refs/temrax/<namespace>` never equal or contain one another, so a project that names its observation namespace `approvals` while keeping the default approval ref is refused `invalid_document` for layer `effective`. `@temrax/core/evidence` exports `evidenceSettings(config)`, which returns the section of version 4 or 5 or, for versions 1 to 3, `evidenceDefaults`. A version-2 or version-3 project may name an observation namespace whose ref root equals or contains a default evidence ref (the namespaces `approvals` and `marker`); it reads as before, but `evidenceSettings` then refuses `invalid_reference` for layer `effective`, so evidence never lies in the observation namespace.

## Version 5: operation, review and merge governance

A version-5 result also always has complete `operation`, `review` and `mergeGovernance` sections and the evidence field `git.contractRef`, merged below the project's fields: `operationDefaults` (mode `single-user`), `reviewDefaults` (family mode `cross-family`, no family policy and no required review, 2 rounds, short check, fix levels `blocker` and `major`, second review role `second-review` without tags, `acceptNonStrict` false), `mergeGovernanceDefaults` (no approver, gate and verdict `observing`) and `contractRefDefault` (`refs/temrax/contracts`). Versions 1 to 4 have none of these keys; `operationSettings(config)`, `reviewSettings(config)` and `mergeGovernanceSettings(config)` of `@temrax/core/config` return the section of version 5 or the defaults, and `evidenceSettings` of a version 1 to 4 result names no contract ref, so no version-2 contract head is authorized there.

The operating mode is a preset (REQ-TEAM-001). `single-user` keeps the defaults: the plan, the verdict and the gate stay `observing` unless the project raises them. When the project layer states `team`, `teamPreset` sets `evidence.verify.effectLevel`, `mergeGovernance.gate.effectLevel` and `mergeGovernance.verdict.effectLevel` to `required` below the project. A layer that states `team` together with any of the three at `observing` is refused `invalid_document` for that layer, so no team configuration runs below its guarantee (REQ-TEAM-006). The effect levels only tell consumers whether the recorded outcome binds; schema checks, checker provenance, data release and the contract authorization have none.

None of the new fields comes from a per-run override: the override still changes only the router fields above, so `review.familyMode`, `review.acceptNonStrict`, `review.required`, the approvers, the effect levels and the contract ref are those of the project layer, which verify and the gate read at the base. The contract ref, the approval ref, the marker ref and the observation namespace's ref root never equal or contain one another, so a version-5 project that names its observation namespace `contracts` while keeping the default contract ref is refused `invalid_document` for layer `effective`. Field forms and the contract store are in [the design note](../../docs/design/config-v5-contract-head-v2.md).

## Refusals and secret checks

`ConfigRefusal` carries a fixed `code` and, for layer failures, `layer` (`defaults`, `project`, `override` or `effective`). It includes no input value, path, native parser message or underlying error. Codes distinguish invalid JSON, invalid documents, unsupported versions, secret-shaped content, invalid patterns, unresolved references, protected overrides, unsupported sources and unavailable sources.

Objects are closed. Duplicate decoded keys and prototype-related keys refuse before merging. JSON syntax is checked first, then duplicate/reserved keys and fixed secret shapes, then the exact version, structure and section semantics. Fixed scans inspect decoded keys and strings, including occurrences JSON would otherwise discard. Invalid JSON is refused without reporting its native parse error.

Configured patterns use ECMAScript regular expressions with the `u` flag. Each layer's patterns scan that layer; the effective patterns scan all supplied layers. The pattern definitions themselves are excluded from their own custom scan. The built-in scan always recognizes selected token prefixes, private-key headers, bearer tokens and credential-bearing URLs. This is accidental-secret detection, not proof that arbitrary text contains no secret; trusted regex runtime is not bounded. The future router must implement data-release filtering using the validated security fields.

## Contract evidence

The v1 to v4 readers, schemas and invented fixtures stay available beside version 5; tests pin the v1 to v4 schema bytes. At this package's merge, any subsequent widening, narrowing or semantic change requires a new version. The independent `config-oracle.json` expectation table was authored before the implementation. Tests exercise its boundary and precedence decisions through public entries, and a real temporary Git repository demonstrates that candidate content and replacement refs do not affect the selected base. These are P1 evidence for claim 8 and the configuration part of candidate isolation; the later gate supplies the remaining end-to-end evidence.

## Version 6

Version 6 adds the project's data release, `security.providerData` (REQ-SEC-003): per provider, the operations, commit sides and attachments that may go to it, and file classes withheld from it in addition to the global exclusions. Every section of version 5 keeps its meaning, and the per-run override cannot set the release. Without a release the router sends nothing once its enforcement lands (M1.S1b). Field forms are in [the design note](../../docs/design/config-v6-provider-data.md). This repository's own file moves to version 6 together with a pin whose reader knows it.
