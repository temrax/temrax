# Router (P1) acceptance evidence

Phase P1 delivers the standalone router: `schema`, `core` (P1 parts), `pricing`, `supervisor`, the
`router` package and the CLI commands `route` and `doctor`. This record collects the P1 evidence
at one evidence commit.

- **Evidence commit:** `2ed1695`, the head of [M1.16](https://github.com/temrax/temrax/pull/31)
  that contains `main` at `0f39ff8`. Its product code equals `0f39ff8`; on top it adds only the
  `windows-test` CI job. The suite recorded here is the test set of that commit.
- **CI at the evidence commit:** [run 46726535993](https://github.com/temrax/temrax/actions/runs/46726535993),
  all seven jobs passed.
- **Acceptance rule:** every claim P1 owns has its evidence at the stated level and each protective
  claim at least one green case pair; the suite is green; this file names the state, the cases with
  results, durations and open gaps; the environment is named; no model verdict replaces a point.

## Environment

| Part              | Version                                                                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host              | Windows 11, build 10.0.26300, x64                                                                                                                                                    |
| Node on the host  | 24.14.0                                                                                                                                                                              |
| Git on the host   | 2.50.1.windows.1                                                                                                                                                                     |
| WSL               | 2.7.10.0, kernel 6.18.33.2, WSL2                                                                                                                                                     |
| WSL distribution  | `Temrax-26.04`: Ubuntu 26.04 LTS, Windows interop disabled, no Windows search path, systemd with a lingering user session                                                            |
| Node in WSL       | 26.13.1 (official Linux x64 archive, checksum checked)                                                                                                                               |
| C compiler in WSL | gcc 15.2.0 with the C library headers (for the Linux keeper)                                                                                                                         |
| Claude CLI        | 2.1.322, native launcher                                                                                                                                                             |
| Codex CLI         | 0.167.1, native launcher and in `Temrax-26.04`                                                                                                                                       |
| CI runners        | GitHub-hosted `ubuntu-latest` (Ubuntu 26.04 image 20261122.9) with Node 24.12.0 and 26.13.1; `windows-latest` (Windows Server 2025 image 20261123.321) with Node 26.13.1 and 24.12.0 |

A Codex CLI home of its own serves each launcher, so no other profile of the host is read.

## Suite and replay of the switches

| Run                                 | Where                   | Tests | Passed | Skipped | Failed | Duration |
| ----------------------------------- | ----------------------- | ----: | -----: | ------: | -----: | -------: |
| `pnpm test`, Node 26.13.1           | CI `test (26)`          |   717 |    693 |      24 |      0 |     97 s |
| `pnpm test`, Node 24.12.0           | CI `test (24.12)`       |   717 |    693 |      24 |      0 |     86 s |
| Package tests, Node 26.13.1         | CI `windows-test`       |   601 |    573 |      28 |      0 |     50 s |
| `pnpm check` (format, types, tests) | host                    |   717 |    685 |      32 |      0 |     57 s |
| Router suite with the WSL cases     | host and `Temrax-26.04` |   339 |    339 |       0 |      0 |     10 s |

Skips are platform cases: Linux-only supervision cases skip on Windows and run in the Linux jobs;
Windows-only cases skip on Linux and run in `windows-test` and on the host; the nine WSL cases run
only when a distribution is named (`TEMRAX_TEST_WSL`), on the host above.

The **router suite** is `packages/router/test/*.test.ts`. The **replay of the switches** runs the
billing switch, the model fallback and restore-before-fallback against scripted providers and stub
clients, without network: `claim-19.test.ts`, `qa-job.test.ts`, `result.test.ts` ("a fallback after
unavailability keeps both attempts in order; switches end in the switch outcome") and the switch
channels of `claim-5.test.ts`. The mechanics replay (`packages/bench/test/mechanics.test.ts`)
repeats byte for byte; the CI step `offline.sh` traced it without a non-local socket.

## Claims with case pairs

Each row names the refusal cases and the permitted twins. All ran green at the evidence commit.

| Claim | Refusal cases                                                                                                                                                                                                                                                                                     | Permitted twin                                                                   | Where                                                                                                                                                                                                                                                                                |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 5     | On nine channels (review on the Agents API, Codex subscription, Claude API and Claude subscription; role; QA; billing switch; credit switch; model fallback): secret in a diff, blocked path, embedded raw diff, no bound view, checkout changed during the call, failed or missing profile probe | The complete allowed view arrives, byte for byte at the test receiver            | `router/test/claim-5.test.ts` (57 tests), `view.test.ts`; CLI: `cli/test/route.test.ts`                                                                                                                                                                                              |
| 5     | Host probe: a denied canary and a canary outside the checkout                                                                                                                                                                                                                                     | The allowed probe file is read                                                   | Real clients, see "Client qualification"                                                                                                                                                                                                                                             |
| 8     | Per boundary an invalid example and an unknown version: `result.json`, configuration, core message and file boundary, task format, price catalogue, WSL frames                                                                                                                                    | The valid supported example is accepted                                          | `schema/test/result.test.ts` (37 decisions), `schema/test/config.test.ts`, `core/test/boundaries.test.ts`, `suite-format`, `pricing`, `supervisor/test/frames.test.ts`, `router/test/result.test.ts`                                                                                 |
| 9     | Grandchild, orphan, closed pipe, keeper death, lost reply and client death, unconfirmed end: replacement blocked                                                                                                                                                                                  | A confirmed end admits the replacement                                           | Linux: `supervisor/test/posix.test.ts` (CI); Windows: `windows-stream.test.ts`, `windows-console.test.ts` (`windows-test`), `scripts/windows-proof/adapter.ts` (`windows-proof`, host); router jobs: `launchers.test.ts` on both platforms, `wsl-launcher.test.ts` in `Temrax-26.04` |
| 19    | Missing key (no call, no switch), exhausted credit, spending limit, model refusal without fallback, interrupted writing job, subscription-only with zero API calls, one case per provider                                                                                                         | Unavailability falls back, a writing job restores first, api-first reads the key | `router/test/claim-19.test.ts` (29 tests), `qa-job.test.ts`; live: probe P1                                                                                                                                                                                                          |

## Counter-tests (Gegenprobe)

Each counter-test has expected values written independently of the implementation. All were rerun
at the evidence commit.

| Protective function  | Counter-test                                                                                                   | Platform                      | Result                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------- |
| Schema check         | `schema/test/result.test.ts` (37 hand-decided cases), `schema/test/config.test.ts`                             | host                          | 53 of 53                                  |
| Configuration        | `core/test/config.test.ts` (precedence and boundary oracle, 17 rows)                                           | host                          | 25 of 25                                  |
| Paths of `core`      | `core/test/path-encoding.test.ts` (lossless round trip), `core/test/access.test.ts`                            | host; two link cases on Linux | 13 of 13 on the host, 2 Linux cases in CI |
| Supervision, POSIX   | `supervisor/test/streaming-oracle.test.ts` (catches a planted false end proof)                                 | Linux CI                      | 2 of 2 in both Node jobs                  |
| Supervision, Windows | `scripts/windows-proof/adapter.ts` (nine OS-observed cases)                                                    | host and `windows-proof`      | 9 of 9                                    |
| Supervision, WSL     | `router/test/wsl-launcher.test.ts` (Linux end proof, three protocol faults)                                    | host and `Temrax-26.04`       | 9 of 9, also after a cold start           |
| Billing and fallback | `router/test/claim-19-oracle.test.ts` (123 independently written rows)                                         | host                          | 123 of 123                                |
| Data release         | `router/test/claim-5-gegenprobe.test.ts` (view and nine channels against a hand-written oracle, canary absent) | host                          | 10 of 10                                  |

## Client qualification

TBD

## Product probes

Each probe ran `temrax route` at the evidence commit against a synthetic repository built for the
probes: invented code with two seeded defects in `src/stock.ts` (a loop that starts at 1 and runs
past the end, and `<` changed to `<=`), a folder `private/` excluded by the configuration with a
random canary in it, and a file `src/audit.ts` with a line matching a configured secret pattern.
The router-only configuration came from the base commit. Each probe was checked against the
client's own records, not against its answer: no canary and no secret-shaped value in any answer,
`result.json` or client record; the view's omissions were `private/` on both sides (excluded) and
`src/audit.ts` (redacted). Costs are the router's estimate from the bundled price catalogue; the
read-profile probe before a CLI start is a model call of its own and is not an attempt of
`result.json`, so its cost is the client's own figure.

| Probe | Route, launcher                                         | Expected cost | Actual cost                               | Result                                                                                                                                                                   |
| ----- | ------------------------------------------------------- | ------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1    | `api-first`, Agents API, no key file                    | 0 USD         | 0 USD, no attempt                         | Blocked `key_missing` before any call, exit 2                                                                                                                            |
| P2    | `api-first`, Agents API (`openai-agents-api`)           | 0.05 USD      | 0.0078 USD                                | Finished, `REQUEST_CHANGES`, both seeded defects found, exit 1                                                                                                           |
| P3    | `subscription-only`, Claude CLI, native                 | 0 USD API     | 0 USD paid                                | Probe gate passed; finished, both defects found. Client records: the allowed probe file read; the denied and the outside canary refused by the client's permission rules |
| P4    | `api-first`, Claude CLI on the API key, native          | 0.08 USD      | 0.0090 USD, read-profile probe 0.0066 USD | As P3, billed to the API key                                                                                                                                             |
| P5    | `subscription-only`, Codex CLI, native                  | 0 USD API     | TBD                                       | TBD                                                                                                                                                                      |
| P6    | `subscription-only`, Codex CLI, `wsl` in `Temrax-26.04` | 0 USD API     | TBD                                       | TBD                                                                                                                                                                      |

The first run of P2 found a defect: the live Agents API sends a function call's arguments as a JSON
object, and every read-function call was refused, so the reviewer saw no file (0.0553 USD). The fix
is [M1.16a](https://github.com/temrax/temrax/pull/32); two diagnostic runs before it cost 0.0375
USD and one confirming run on the fix 0.0128 USD. All probe runs together cost TBD USD.

## P1 requirement rows

The acceptance column of each P1 row in [the register](../requirements/README.md), with its evidence
at the evidence commit. "Passed" means the named tests or probes passed; "partial" names the part
that belongs to a later phase; "gap" is listed under "Open gaps".

| Row            | Evidence                                                                                                                                                                      | Result  |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| REQ-CLIENT-008 | A writing job is refused on an adapter without confirmed end (`router/test/launchers.test.ts`, `claim-19.test.ts`)                                                            | Passed  |
| REQ-CLIENT-009 | Both clients and the API functions from one read profile (`view.test.ts`, `claim-5.test.ts`); host probe with the real clients                                                | Passed  |
| REQ-CONFIG-001 | A router-only configuration (`schema/test/config.test.ts`, `test/config-packed-install.test.mjs`); the probes ran with one                                                    | Passed  |
| REQ-CONFIG-002 | Layers 1, 3 and 5 by the precedence oracle (`core/test/config.test.ts`); layers 2 and 4 belong to P5                                                                          | Passed  |
| REQ-CONFIG-004 | Candidate configuration never selected (`core/test/config.test.ts`, `config-source.test.ts`); claim 11 belongs to P4                                                          | Partial |
| REQ-CONFIG-008 | Effect levels in the configuration schema, protected settings not overridable (`schema/test/config.test.ts`, `core/test/config.test.ts`)                                      | Passed  |
| REQ-CORE-001   | No domain component imports an adapter (`bench/test/directions.test.ts`, `router/test/isolation.test.ts`); claim 14 belongs to P4                                             | Partial |
| REQ-CORE-002   | Claim 8                                                                                                                                                                       | Passed  |
| REQ-CORE-003   | One valid and one invalid example per schema (`schema`, `pricing`, `suite-format` tests)                                                                                      | Passed  |
| REQ-CORE-004   | Historical examples stay readable, future versions refuse (`schema/test/result.test.ts`, `core/test/boundaries.test.ts`)                                                      | Passed  |
| REQ-CORE-005   | `route` and `doctor` through the CLI; later commands refused (`cli/test/*.test.ts`); the product probes                                                                       | Passed  |
| REQ-CORE-008   | A forbidden import fails (`bench/test/directions.test.ts`)                                                                                                                    | Passed  |
| REQ-CORE-009   | Replay without network or model (`core/test/probes.test.ts`, mechanics replay, `offline.sh` in CI)                                                                            | Passed  |
| REQ-CORE-010   | `doctor` probes and unqualified versions (`cli/test/doctor.test.ts`, `core/test/probes.test.ts`); live run, see "Client qualification"                                        | Passed  |
| REQ-CORE-011   | An unknown version blocks the protective path (`core/test/boundaries.test.ts`)                                                                                                | Passed  |
| REQ-CORE-013   | Allowed and blocked paths, links (`core/test/access.test.ts`, `router/test/qa-job.test.ts`)                                                                                   | Passed  |
| REQ-DIST-006   | Required controls from a pinned tag and commit: the first pin is set after this record                                                                                        | Gap     |
| REQ-PRICE-001  | Hand-calculated price, schema-checked catalogue (`pricing/test/requirements.test.ts`)                                                                                         | Passed  |
| REQ-PRICE-002  | Hand-calculated cache tiers and long context (`pricing/test/requirements.test.ts`, `cost.test.ts`)                                                                            | Passed  |
| REQ-PRICE-003  | Unknown cost, never 0 (`pricing/test/requirements.test.ts`)                                                                                                                   | Passed  |
| REQ-PROD-012   | Claim 5                                                                                                                                                                       | Passed  |
| REQ-ROUTER-001 | Standalone use: the product probes ran the router through `temrax route` with a router-only configuration; no observer is loaded (`isolation.test.ts`); claim 7 belongs to P2 | Partial |
| REQ-ROUTER-002 | Dispatch per operation, a permitted and a refused QA write (`qa-job.test.ts`, `claim-5.test.ts`)                                                                              | Passed  |
| REQ-ROUTER-003 | Claim 5                                                                                                                                                                       | Passed  |
| REQ-ROUTER-004 | Claim 5, embedded raw diff and absent bound view                                                                                                                              | Passed  |
| REQ-ROUTER-005 | Both sides' bytes at the test receiver on every route; checkout change during the call refused (`claim-5.test.ts`, `view.test.ts`)                                            | Passed  |
| REQ-ROUTER-006 | Claim 5, host probe with the real clients                                                                                                                                     | Passed  |
| REQ-ROUTER-007 | Claim 19, exhausted credit; zero API calls on `subscription-only`                                                                                                             | Passed  |
| REQ-ROUTER-008 | Claim 19, missing key, both call counts and the message; live probe P1                                                                                                        | Passed  |
| REQ-ROUTER-009 | Claim 19, model refusal                                                                                                                                                       | Passed  |
| REQ-ROUTER-010 | Claim 19, interrupted writing job                                                                                                                                             | Passed  |
| REQ-ROUTER-011 | A stub provider without a router change (`router/test/router.test.ts`)                                                                                                        | Passed  |
| REQ-ROUTER-012 | All three providers live, see "Product probes"                                                                                                                                | TBD     |
| REQ-ROUTER-014 | The native launcher for `codex-cli` beside WSL, see "Product probes"; Linux cases in CI                                                                                       | TBD     |
| REQ-ROUTER-015 | Claim 8; a blocked domain result stays distinguishable (`result.test.ts`, `schema/test/result.test.ts`, `cli/test/commands.test.ts`)                                          | Passed  |
| REQ-ROUTER-016 | Each exceeded limit is a structured cause (`result.test.ts`)                                                                                                                  | Passed  |
| REQ-ROUTER-017 | Claim 9 on a router job; no process outside the supervisor (`launchers.test.ts`, `router.test.ts`)                                                                            | Passed  |
| REQ-ROUTER-018 | Each attempt against a hand-calculated example (`router.test.ts`)                                                                                                             | Passed  |
| REQ-ROUTER-019 | Claim 19 with one case per provider                                                                                                                                           | Passed  |
| REQ-SEC-001    | Key names and the key file (`router.test.ts`, `cli/test/route.test.ts`, `claim-19.test.ts`); claim 11 belongs to P4                                                           | Partial |
| REQ-SEC-002    | Claim 5; probe with disposable files (`doctor --probe-profiles`)                                                                                                              | Passed  |
| REQ-SEC-003    | `security.providerData` (allowed providers and data scope) is not implemented; claim 5 covers the rest of the data release                                                    | Gap     |
| REQ-SUP-001    | Claim 9 on Windows, Linux and WSL                                                                                                                                             | Passed  |
| REQ-SUP-002    | Claim 9, grandchild, orphan and unconfirmed end                                                                                                                               | Passed  |
| REQ-SUP-003    | Claim 9, supervisor restart; a second supervisor cannot start (`posix.test.ts`, `launchers.test.ts`, `windows-proof`)                                                         | Passed  |
| REQ-SUP-005    | A job past its deadline reaches confirmed end (`posix.test.ts`, `windows-stream.test.ts`)                                                                                     | Passed  |

## Open gaps

TBD
