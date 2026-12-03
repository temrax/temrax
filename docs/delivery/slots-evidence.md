# Slots (P3) acceptance evidence

Phase P3 delivers slots and resources: configuration version 3 with its `execution` section and the
slot-state record in `schema`, the execution seams in `core`, `@temrax/slots` (N load slots, the
exclusive window, cancel, reap and the operator release), the resource providers `none` and
`postgres-docker` in `@temrax/resources`, the supervisor's host entry, and the CLI command `slot`
with the slot check of `doctor`. This record collects the P3 evidence at one evidence commit, for
the acceptance of milestone M3.

- **Evidence commit:** `7efdd2b`, a commit of [M3.4](https://github.com/temrax/temrax/pull/58) that
  contains `main` at `ca52d67` (M3.2). Commits after it change only this record and the package row.
  The suite recorded here is the test set of the evidence commit.
- **CI at the evidence commit:** [run 47212193168](https://github.com/temrax/temrax/actions/runs/47212193168),
  all eight jobs passed.
- **Stage:** slots were not in Temrax's own use at the evidence commit; they entered as `observing`
  after this acceptance with `pin-5`, when the pinned review starter took a load slot (see
  [slots in own use](self-hosting.md#slots-in-own-use)).
- **Acceptance rule:** every claim P3 owns has its evidence at the stated level and each protective
  claim at least one green case pair; the suite is green; this file names the state, the cases with
  results, durations and open gaps; the environment is named; no model verdict replaces a point.
- **Row rule:** a row is `passed` only when every part of its acceptance is shown at the evidence
  commit on the platforms it names; otherwise `partial`, with the missing part named; `gap` when
  nothing of it is shown. A counter-test counts only when it ran at the evidence commit. A row whose
  release column splits phases is judged on its P3 part, which the row names.

## Environment

| Part               | Version                                                                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host               | Windows 11, build 10.0.26300, x64                                                                                                                                                                                                             |
| Node on the host   | 24.14.0                                                                                                                                                                                                                                       |
| Git on the host    | 2.50.1.windows.1                                                                                                                                                                                                                              |
| Docker on the host | Docker Desktop 4.80.0 with its Linux engine 29.6.1 (linux/amd64); the adapter pins the client API to 1.44                                                                                                                                     |
| PostgreSQL         | `postgres:18.4`, pinned by digest, in the container the adapter creates                                                                                                                                                                       |
| CI runners         | GitHub-hosted `ubuntu-latest` (image `ubuntu-26.04`, version 20261111.635) with Node 24.12.0 and 26.13.1, Docker on the runner for `resources-docker`; `windows-latest` (image `windows-2025-vs2026`, version 20261111.635) with Node 26.13.1 |

The slot core needs a supervisor of the host: on Windows its native helper (built with the
system's .NET Framework C# compiler), on Linux procfs and the keeper compiled with `cc`. The surface
is the CLI (`temrax slot`, `temrax doctor`) and the slot API of `@temrax/slots`.

## Suite

| Run                                            | Where                 | Tests | Passed | Skipped | Failed | Duration |
| ---------------------------------------------- | --------------------- | ----: | -----: | ------: | -----: | -------: |
| `pnpm test`, Node 26.13.1                      | CI `test (26)`        | 1,357 |  1,330 |      27 |      0 |    127 s |
| `pnpm test`, Node 24.12.0                      | CI `test (24.12)`     | 1,357 |  1,330 |      27 |      0 |    128 s |
| Package tests, Node 26.13.1                    | CI `windows-test`     | 1,228 |  1,197 |      31 |      0 |    224 s |
| `postgres-docker` evidence and resource tests  | CI `resources-docker` |    24 |     24 |       0 |      0 |     19 s |
| `pnpm typecheck` and `pnpm test`, Node 24.14.0 | host                  | 1,357 |  1,322 |      35 |      0 |     81 s |

Skips are platform cases of the router and the supervisor (Linux-only supervision cases on Windows,
Windows-only cases on Linux, cases that need a named WSL distribution, the Codex read-profile
counter-test that needs the real client) and the `postgres-docker` evidence case outside the
`resources-docker` job, which names its gap when skipped. No other P3 test is among them: every
test file named below ran and passed in all three CI test jobs.

## Claim 10 (protective): at most N load slots and one exclusive window; after a crash only reap releases the slot

The claim's guarantee case pairs: exercise N+1 contenders, holder death and concurrent load and
exclusive acquisition through the slot API held for the run, against a counter that is independent
of the slot state; a permitted acquisition succeeds within capacity and exclusivity.

**Cases** (`packages/slots/test/claim-10.test.ts`, real contender processes, each holding through a
protected run of the supervisor; a counter of tokens the contender processes take and return,
which never reads the slot state):

| Case                                                            | Twin that must succeed                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| N+1 contenders (N = 2): the third waits until a holder releases | the N within capacity are admitted at once on distinct slots |
| concurrent load and window contenders never overlap             | each is admitted in turn                                     |
| load then window, window then load: each excludes the other     | the second is admitted once the first released               |
| holder death: the killed holder's slot stays taken until `reap` | `reap` releases it; a living holder is kept                  |
| a protected run ends only through `cancel` on the slot API      | `cancel` ends it with a confirmed end                        |
| a holder dies during its run: `reap` waits for the run's end    | after the end, `reap` releases                               |
| a run past the runtime limit is cancelled for `runtime_limit`   | its elapsed time is reported, the hold is then released      |
| positive control: the counter sees more holders than tokens     | –                                                            |

**Counter-test of the claim (rerun at the evidence commit):** `packages/slots/test/claim-10-oracle.test.ts`,
written in the previous package by an agent that read only the requirements, the architecture
records and the contract texts. Its oracle counts holds from what the API returned to its callers
and from the processes it controls, never from the slot state: 13 cases (self-check with six
planted violations, exclusion in both orders and concurrently, N+1, arrival order, holder death and
reap, cancellation, runtime limit, refusals with twins, four processes in a stress run).

**The operator release.** Claim 10 says that after a crash only reap releases a slot. This package
adds the operator's release of one hold that reap can never end. It has reap's precondition and
is recorded as a reap: it is refused while the supervisor does not prove the holder ended
(`holder_living`, `holder_unknown`); it needs the supervisor's positive evidence that no helper
of the hold's job works any more (no job, a terminal job, a reserved start whose generation never
appeared, or an unconfirmed end whose helper the supervisor proved lost) and is refused
(`run_active`) for every other state, also when the job's records cannot be read or a lookup
cannot show that the job directory does not exist; it logs its
entry before anything of the hold changes; it removes the hold only against the record's current
holder and records it in `reaped` (`holder_ended`). It adds only the operator's statement that the
job's processes or the lease's resource were ended through the operating system. Its cases are in
`packages/slots/test/operator-release.test.ts` (10) and in an independent counter-test written
from the contract text alone, `packages/slots/test/operator-release-oracle.test.ts` (36 cases;
first comparison 33 agreed, the three others were the release of a job whose records cannot be
read and the order of lease ends and log entry, where the implementation now follows the
counter-test's reading). Each count below is the number of the file's cases whose names the
job's log shows as passed.

| Test file                                                  | `test (24.12)` | `test (26)` | `windows-test` |
| ---------------------------------------------------------- | -------------- | ----------- | -------------- |
| `packages/slots/test/claim-10.test.ts` (8)                 | 8 passed       | 8 passed    | 8 passed       |
| `packages/slots/test/claim-10-oracle.test.ts` (13)         | 13 passed      | 13 passed   | 13 passed      |
| `packages/slots/test/operator-release.test.ts` (10)        | 10 passed      | 10 passed   | 10 passed      |
| `packages/slots/test/operator-release-oracle.test.ts` (36) | 36 passed      | 36 passed   | 36 passed      |
| `packages/slots/test/platform-neutral.test.ts` (2)         | 2 passed       | 2 passed    | 2 passed       |
| `packages/slots/test/slots.test.ts` (26)                   | 26 passed      | 26 passed   | 26 passed      |
| `packages/cli/test/slot.test.ts` (11)                      | 11 passed      | 11 passed   | 11 passed      |

**Result:** `passed`. Every case pair and both counter-tests ran and passed at the evidence commit on
Linux (two Node lines) and on Windows. The real workload below adds a plausibility count on the
development host.

## Claim 8 at the P3 boundaries

| Boundary                                                | Invalid example and unknown version refused, valid twin accepted                                                                                                                                                                                                                                    | Where                                                                                        |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Configuration version 3 (`execution`)                   | out-of-range slot values, lanes above load, a state folder outside the pattern, an option-like image, an unknown provider, version 4, `execution` in version 2; versions 1 and 2 load unchanged; its counter-test oracle (586 rows)                                                                 | `packages/schema/test/config-v3.test.ts`, `packages/core/test/slot-contracts-oracle.test.ts` |
| Configuration through `temrax slot`                     | the same refusals as `config_refused` with exit 3 before anything is written; versions 1, 2 and 3 accepted                                                                                                                                                                                          | `packages/cli/test/slot.test.ts` (configuration)                                             |
| Slot-state record                                       | an unknown or fractional version, missing or unknown parts, an invalid twin of every field, duplicate acquisitions, a window beside load holds, secret shapes, an oversized record; the valid twin parses                                                                                           | `packages/schema/test/slot-state.test.ts`                                                    |
| Slot-state file and lock files                          | a byte order mark, invalid UTF-8, invalid JSON, an unknown or fractional version, an unknown or repeated key, a window beside load holds: refused `state_unreadable`, never replaced; a lock file that names no owner exactly, a living or unprovable owner: never removed; the valid twins proceed | `packages/slots/test/slots.test.ts`                                                          |
| Slot-state file through `temrax slot` and `doctor`      | not JSON, a byte order mark, schema version 2: blocked `state_unreadable` (exit 2) and the bytes unchanged; a state location that is a file, a link or a junction: `state_unreadable` in `doctor`, never skipped; the valid twins read                                                              | `packages/cli/test/slot.test.ts` (claim 8), `packages/cli/test/doctor.test.ts` (slot state)  |
| Command line of `temrax slot`                           | an unknown operation, a positional argument, `--name=value`, an option of another operation, invalid lanes, labels, deliveries and acquisitions, a command that is not a fully qualified file: refused without repeating the value                                                                  | `packages/cli/test/slot.test.ts` (allow-lists)                                               |
| Resource adapter answers (Docker and PostgreSQL output) | an unknown client API version, an answer that does not decode, repeated JSON names, a list row that is not a container: never success; the recorded answers of API 1.44 and PostgreSQL 18.4 decode                                                                                                  | `packages/resources/test/postgres-docker.test.ts`, `packages/resources/test/json.test.ts`    |
| Wait events                                             | written only through the observation inbox, which validates each event against the observer event schema version 1 before it writes; nothing reads them in P3 but the observer's collector, whose boundary is P2 evidence                                                                           | `packages/cli/test/slot.test.ts` (wait reasons)                                              |

The operator log is written, never read, in this phase.

**Result:** `passed` for every boundary P3 adds.

## Requirement rows

| Row                                                                                                                                          | Status    | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| REQ-SLOTS-001: N load slots and one exclusive window in platform-neutral Node; after a crash only reap may release a slot                    | `passed`  | Claim 10 above, on Windows and Linux, with the operator release recorded as a reap of one hold (its precondition and record are reap's). Platform-neutral: the import check below.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| REQ-SLOTS-002: resources as adapters with lease, release, status, cancel and reap; `postgres-docker` and `none`; a replaceable backend       | `passed`  | `packages/resources/test/replaceable.test.ts`: `none`, `postgres-docker` and a stub resource bind without a change to slots; the stub carries leases through the slot API in `packages/slots/test/slots.test.ts`. `postgres-docker` against a real Docker with a Linux daemon: `packages/bench/test/resources-docker.test.ts` in the CI job `resources-docker` (lease, use, status, cancel, release, reap) and the host run below through `temrax slot`. The slot backend is the replaceable `SlotBackend` of `@temrax/core/execution`; the file backend is one implementation and `openSlots` takes another as `backend`. |
| REQ-SLOTS-003: a protected run ends only through cancel on the slot API                                                                      | `partial` | Shown: `cancel` ends a protected run with a confirmed end (claim 10 cases, counter-test, `temrax slot cancel` in `packages/cli/test/slot.test.ts` and on the host); every other way through the slot API and the CLI refuses while the run has no confirmed end: `release` and a second `run` (`run_active`), `reap` (`holder_living`, `run_unconfirmed`), the operator release (`run_active`); a holder's death leaves the run to its supervisor. Missing: a cancellation from outside Temrax (an agent's kill command against the job's processes) is not refused; that refusal is the client hook of a later phase.     |
| REQ-SLOTS-004: load slots and the window exclude each other in both acquisition orders                                                       | `passed`  | Claim 10 cases "both acquisition orders" and "concurrent load and window contenders", the counter-test's exclusion cases (both orders, started together, four processes), on Windows and Linux; the host run below never saw the window beside a load hold.                                                                                                                                                                                                                                                                                                                                                                |
| REQ-SUP-005 (slots part): every job a time limit; slot count, lanes, acquisition deadline, runtime reporting and job cancellation separately | `passed`  | Each slot parameter acts alone: `packages/slots/test/slots.test.ts` ("the slot parameters act separately"); a run past its runtime limit is cancelled with `runtime_limit` and reaches a confirmed end (claim 10 case and counter-test, on Windows and Linux); the parameters come from configuration version 3 through `temrax slot` (`packages/cli/test/slot.test.ts`). The P1 part (the supervisor's time limit) is earlier evidence.                                                                                                                                                                                   |
| REQ-CORE-005 (`slot`): the CLI is the primary contract                                                                                       | `passed`  | `packages/cli/test/slot.test.ts` runs every operation of `temrax slot` through the CLI entry on Windows and Linux: allow-lists, the configuration rule, `run` with a real command through the supervisor (exit codes, the window, arguments as a vector), refusals before a hold, wait reasons, `cancel`, `reap`, the operator release, claim 8. `slot` left the refused table (`packages/cli/test/commands.test.ts`); the packed CLI is installed and started offline (`test/packed-install.test.mjs`).                                                                                                                   |
| REQ-NFR-004: the core needs neither PowerShell nor WSL                                                                                       | `passed`  | The slot cases run on Windows and Linux (claim 10 above). `packages/slots/test/platform-neutral.test.ts` walks the import closure of the slot path (`@temrax/slots` and both resource providers, through the supervisor's host entry): no WSL module and no PowerShell or WSL call in any of its sources, with a planted positive control. Platform code stays in the supervisor's host entry and its Windows and POSIX folders.                                                                                                                                                                                           |

## `temrax slot` and `doctor`

| Part                   | Shown by                                                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations and options | `run`, `status`, `cancel`, `reap`, `release --operator`; allow-lists per operation; the command after `--` as a vector through the supervisor, never through a shell or the search path                                                     |
| Configuration          | version 3 `execution` through `--config-dir`; versions 1 and 2 and none: the documented defaults; the output names which applied                                                                                                            |
| Wait reasons           | a queued run emits `time_span` wait start and end, reason `slot` or `host`, into the observation inbox of `--root` (default `--config-dir`); no free text, no path                                                                          |
| `doctor`               | the slot state of every state location below the CLI's state folder, on every platform (`slots`, `slots.<state folder>`: `reap_needed`, `holder_unknown`, `state_unreadable`, `state_busy`); the supervisor's job directories named as such |

## Real workload on the development host

At the evidence commit on the Windows host, through the CLI entry, with a version 3 configuration (two
load slots, the window offered, one `postgres-docker` resource through Docker Desktop's Linux
engine):

| Count                                                                            | Value                                                |
| -------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Commands competing                                                               | 3 (two load holds, one window)                       |
| Run with a `postgres-docker` lease (database used through the lease role)        | 1, exit 0                                            |
| Run cancelled through `temrax slot cancel`                                       | 1, cancel `ended`, run ended with the cancel request |
| Window request: waited behind the load holds, wait reason, inbox events          | 1, `host`, start and end written                     |
| Status samples during the run: most load holds, most windows, window beside load | 27 samples: 2, 1, never                              |
| Final `status`, `reap`, `doctor`                                                 | no hold, nothing reaped or kept, `doctor` exit 0     |
| Duration                                                                         | 18.2 s in all; the window request waited 12.7 s      |

## Open gaps

- **`compose` provider** (REQ-SLOTS-005): after version 1 (decided for M3).
- **Cancellation from outside Temrax** (REQ-SLOTS-003): an agent's kill command against a protected
  run's processes is not refused; the client hook of a later phase refuses it.
- **`postgres-docker` on the Windows CI runner:** GitHub's Windows runners give no Linux containers;
  the Windows host carries it through Docker Desktop's Linux engine (host run above), Linux CI
  through the `resources-docker` job. The Windows CI cases use `none` and a stub.
- **Claim 10 inside WSL 2:** slots run on Linux including WSL 2; no WSL distribution ran the cases in
  CI or on the host.
- **Windows job directories in `doctor`:** not inspected (`not_run`), because the Windows
  supervisor's inspection ends a lost helper's job object, also from a copy of its records; the slot
  state itself is inspected on every platform, and the jobs of holds are decided by `temrax slot
reap`.
- **One load count per state location:** the version 1 record holds no load count, so contenders of
  one state folder with different counts each apply their own; configure one count per state folder.
- **Holds no path ends:** a hold whose holder ended and whose job records the supervisor cannot
  read (a job directory the operating system cannot look up included), or whose job reports a
  failed output reader, keeps its slot: neither `reap` nor the
  operator release can show that the job's helper no longer works, and the slot API does not
  release without that evidence. Such a hold blocks its slot until its job directory is repaired
  outside Temrax; none occurred in any run.
- **Own use:** the pinned review starter took no load slot at the evidence commit; it does since
  `pin-5` (see [slots in own use](self-hosting.md#slots-in-own-use)).
