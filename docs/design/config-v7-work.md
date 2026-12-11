# Configuration version 7 for worker turns

The project can authorize a provider for `work`, select the roles eligible to work and set
limits on turns. These are separate decisions. This version also lets the project control the
observer's measurement line. It adds no launcher or result format.

## Reading the project

The reader selects the frozen schema for the exact integer version, 1 through 7. A higher
integer gives `unsupported_version`. After validation, a feature applies from its first version
onwards. All [version 6 rules](config-v6-provider-data.md) still apply except for the changes
below. Earlier projects keep their effective shape. In particular, the loader adds neither
`work` nor a measurement switch to a version 6 project.

Only the project can set these fields. A per-run override cannot grant work, change its limits
or opt in to the measurement line. For a worker turn the trusted base supplies the project
configuration, including the assignments and their profiles. This repository keeps its own
file at version 6 until a separate rule change with a compatible pin.

## Work settings

The optional top-level object `work` is closed. Its three fields are optional.

| Field                | Accepted values                                                                        | Default |
| -------------------- | -------------------------------------------------------------------------------------- | ------- |
| `roles`              | 0 to 256 distinct identifiers, each a `router.assignments[].role` in the same document | `[]`    |
| `timeoutMs`          | Integer from 1 to 2147483647 milliseconds per turn                                     | 3600000 |
| `maxConcurrentTurns` | Integer from 1 to 256 across the project                                               | 1       |

The time bound fits a timer and the count uses the same range as the load slots. A turn has
its own deadline independent of review timeouts. With no roles, no turn is eligible. A role
names an assignment, even if a profile has the same spelling. A missing assignment gives
`invalid_reference` both on input and after merging layers. This prevents an override from
supplying a missing assignment or removing a required one. An extra field, duplicate role,
wrong type or value outside the bounds gives `invalid_document`. Numbers are judged by their
exact decimal tokens.

## Provider release

In version 7 each `security.providerData` entry lists one to four distinct operations from
`review`, `qa`, `role` and `work`. Version 6 still rejects `work`. The predicate checks one
provider and one operation at a time (REQ-SEC-003).

| Project release for a work request           | Predicate result                                |
| -------------------------------------------- | ----------------------------------------------- |
| Missing                                      | `provider_data_missing`                         |
| Empty, or only another provider lists `work` | `provider_data_unreleased`                      |
| The provider lists only earlier operations   | `provider_data_unreleased`                      |
| The provider explicitly lists `work`         | The provider's entry, with all its restrictions |

A refusal permits no send, including a probe. A work release grants no other operation. A
worker must also have an eligible role. The release predicate alone never starts a turn.

## Measurement line

`observation.measurementLine` is an optional boolean, default `false` (REQ-OBS-019). The
project's decision from version 7 onwards is final even when the host requests the opposite.
Older documents cannot express this choice, so their callers keep their existing switches.

| Version                    | Local output of `observe --measurement-line <delivery>` | Permission to post at landing                     |
| -------------------------- | ------------------------------------------------------- | ------------------------------------------------- |
| 1 to 6                     | Explicit request suffices                               | Only `TEMRAX_OBS_<NAMESPACE>_MEASUREMENT_LINE=on` |
| 7 onwards, absent or false | Omit the line                                           | Off                                               |
| 7 onwards, true            | Return the requested delivery's line                    | On                                                |

Without a delivery selector the CLI prints no measurement line. It never posts. When enabled,
a requested delivery missing from the report still gives `null`. The report and journal are
unchanged. In `@temrax/core/observation`, `measurementLineEnabled(config, 'local')` checks a
local request. For posting, `measurementLineEnabled(config, { environment })` reads the host
variable only for older projects. The separate posting tool must use this decision at
submission and collection before a project adopts version 7. Its existing host-only check
cannot enforce the new switch.
