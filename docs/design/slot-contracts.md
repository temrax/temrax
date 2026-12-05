# Design note: slot and resource contracts

Scope: the contracts the P3 execution packages build on (M3.2 slots, M3.3 resources, M3.4 CLI).
REQ-SLOTS-001 to -004 (contract part), REQ-SUP-005 (slot parameters), REQ-CORE-007 (resource and
slot backend), REQ-CORE-012, REQ-CONFIG-009; claim 8 at every new boundary. Records
[0002](../architecture/adr/0002-modules-and-dependencies.md) decisions 7, 11 and 14,
[0005](../architecture/adr/0005-interfaces-and-schemas.md) decisions 4 and 6,
[0007](../architecture/adr/0007-job-lifecycle-and-supervision.md) decisions 6–9,
[0008](../architecture/adr/0008-persistence-and-state.md) decision 2. Written new; no slot logic.

## Configuration version 3

`config-v3.schema.json` equals version 2 with `schemaVersion: 3` and one opened section,
`execution`. All fields are optional; the loader fills `executionDefaults`. Per-run overrides stay
limited to router fields, so `execution` cannot change per run.

| Field                         | Meaning (each a separate parameter, REQ-SUP-005)                              | Default   |
| ----------------------------- | ----------------------------------------------------------------------------- | --------- |
| `slots.load`                  | N load slots, integer 1–256                                                   | 2         |
| `slots.lanes`                 | load slots one holder may take at once, 1–256 and at most `load`              | 1         |
| `slots.exclusive`             | whether the one exclusive window may be acquired                              | `true`    |
| `slots.acquisitionDeadlineMs` | longest wait in arrival order before the contender is refused                 | 14400000  |
| `slots.runtimeLimitMs`        | time limit of a held run; past it the slot API cancels the run                | 3600000   |
| `slots.reportIntervalMs`      | interval of elapsed-time reports for a held run                               | 60000     |
| `slots.cancelWaitMs`          | how long `cancel` waits for the confirmed end before it reports `unconfirmed` | 120000    |
| `slots.stateDir`              | name of the slot state folder (see below)                                     | `default` |
| `resources`                   | named resources, at most 256, unique `name`                                   | `[]`      |

Times are integer milliseconds 1–2147483647, read from the exact decimal token. A resource is
`{ name, provider: "none" }` or `{ name, provider: "postgres-docker", container, port, image }`:
`container` a Docker container name, `port` the host port 1–65535, `image` a Docker reference that
starts with a lowercase letter or digit (no option can be smuggled in). `compose` is not offered.
Anything else is `invalid_document`; a provider needing more fields asks for version 4.

## Coexistence and what the pinned router reads

`parseConfig` reads 1, 2 and 3 by the exact integer version; 4 and above are `unsupported_version`.
Versions 1 and 2 stay byte-identical (both schema files pinned by hash) and mean what they meant:
the effective result of a version-1 or version-2 project has no `execution` key. Version 3 keeps
every version-2 rule (observation section, `TEMRAX_OBS_` prefix). The project layer decides the
effective version. The pinned router reads `temrax.config.json` at the review base with the reader
of its pin; `pin-3` and `pin-4` refuse version 3, so this repository's file stays version 2 until
a pin whose reader knows version 3 is set (M3.5); a test asserts it. (Status: since `pin-5` the
file is version 3 with the slot settings of pinned reviews; the test asserts them.) `executionSettings(config)`
gives version 1 and 2 projects the defaults.

## Slot-state record, version 1

`@temrax/schema/slot-state` with `slot-state-v1.schema.json`; `parseSlotState(text)` refuses with
the codes of the configuration reader. One document with a required `schemaVersion` read from its
exact decimal token: absent, fractional or below 1 is `invalid_document`, any other integer than
1 is `unsupported_version`. Then `revision` (write counter, also the arrival clock), `load`
(holds), `window` (the exclusive hold or `null`), `waiting` (contenders in arrival order) and
`reaped` (the last releases after a crash). A hold has `acquisition` (32 lowercase hex digits),
`holder` (process `pid` and OS start identity `created`, as the supervisor records them),
`label` (identifier), `slots` (its load slot numbers; none for the window), `acquiredAt`,
`deadline`, `job` (`null` or the supervisor `generation` and `token` of the protected run),
`leases` (`resource`, `provider`, `adapterVersion`, adapter `lease` id or `null` while
pending) and `cancel` (`null` or `requestedAt` with reason `requested` or `runtime_limit`). A
contender has the `acquisition` it will hold under, `holder`, `label`, `request` (`load` with
`lanes`, or `exclusive`), `arrival`, `arrivedAt` and `deadline`. A reaped entry has
`acquisition`, `entry` (`load`, `window`, `waiting`), `holder`, `reapedAt` and reason
`holder_ended`. Semantic rules: acquisitions unique, load slot numbers unique, a held window means
no load hold, arrivals strictly increasing and not above `revision`, timestamps in the calendar.
No path, command or free text. An unreadable or unknown-version record blocks; it is never empty.

## Interfaces in `core`

`@temrax/core/execution` imports only `@temrax/schema` (dependency row 2), so resource adapters
(row 3) and `slots` (row 5) both depend on it and never on each other; the entry layer supplies
adapters. `ResourceAdapter`: `provider`, `adapterVersion`, `lease`, `release`, `status`,
`cancel`, `reap`, with closed answers: `lease` gives `leased` (lease id, run environment) or
`refused`; `release`, `cancel` and `reap` give `ended`, `refused` or `unconfirmed`; `status`
gives `available` and `leases`, each `null` when unknown. Every non-success carries a reason
from one list (`unavailable`, `deadline_passed`, `cancelled`, `conflict`, `invalid_settings`,
`tool_failed`, `end_unconfirmed`). `SlotBackend`, the replaceable destination of slot state:
`kind`, `read()` (record text, `null` only when none was ever written) and
`compareAndSet(expected, next)`. `bindResources` pairs each configured resource with the supplied
adapter of its provider (`invalid_reference` if missing), so a stub replaces a provider without a
change to `slots`.

**Adapter answers from text.** An adapter that learns a resource's state from a tool's output
decodes it with `decodeExternalFormat` from `@temrax/core`: the format version observed in the
output or the tool's version answer must equal a registered version exactly, and that version's
decoder validates its schema, contract-tested against recorded samples (REQ-CORE-011). Decoded
values map to the answers above by allow-list. Malformed text, an unknown version, a failing
decoder or a value off the list is never success: `lease` is `refused` with `tool_failed`, the
ending operations are `unconfirmed` with `end_unconfirmed`, `status` fields are `null`. Slots
release a lease or a hold only on `ended`; anything else stays held until `reap` proves the end.
In-process answer objects are trusted; what slots persist of them is read back through the
slot-state schema, and the run environment is never persisted.

## State location

`slotStateLocation(stateRoot, stateDir)` is `<stateRoot>/execution/<stateDir>`. `stateDir` is one
lowercase name (as the observation namespace, at most 32 characters, no Windows device name), so it
cannot climb out, name a drive or reach the supervisor's job directories below `<stateRoot>/slots/`.
The folder holds slot-state records only and is never handed to the supervisor as a job directory;
a hold's job directory is derived from its `acquisition` outside it (M3.2). A test checks the
location against the CLI's real places. Verify runs take their folder from
`evidence.verify.stateDir` of configuration version 4 when it names one (same name rule), with every
other slot parameter of `execution.slots`; absent, they share `slots.stateDir`.

## Threat model

External boundary, read exactly: configuration files of every version, slot-state records on disk,
resource adapter answers parsed from text. In scope: invalid or unknown-version configuration or
state accepted; a version-1 or version-2 configuration refused or changed in meaning; this
repository's configuration forced to version 3; a state location that can coincide with a
supervisor job directory; an interface that lets an adapter import `slots` or a domain package
import an adapter. Internal boundary, trusted: values handed between Temrax modules; hostile
objects from own callers are out of scope. Out of scope: later packages' content, performance.

Evidence: claim 8 pairs per new field and record kind, v1/v2 schema hashes and unchanged loads, a
stub adapter, a second review of the schema and loader files, and a Gegenprobe against an oracle
written from the requirements, records and contract texts only.
