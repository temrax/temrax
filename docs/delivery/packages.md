# Delivery packages

One row per package. The delivering pull request sets the status of its own row: `open`,
`in_progress` (the draft pull request is the claim) or `delivered` (the pull request is merged).
The requirements column names the full requirement IDs a package serves; a dash means none are
recorded yet.

## M0

| ID     | Title                                                                 | Requirements                                                                    | Status    | PR                                              |
| ------ | --------------------------------------------------------------------- | ------------------------------------------------------------------------------- | --------- | ----------------------------------------------- |
| M0.1   | Initial setup: scaffold, stage-0 CI and start text                    | REQ-DIST-002, REQ-DIST-003, REQ-DIST-004, REQ-NFR-001, REQ-NFR-002, REQ-SEC-008 | delivered | [#1](https://github.com/temrax/temrax/pull/1)   |
| M0.2   | Public Git hooks and worktree bootstrap                               | REQ-CORE-012, REQ-DIST-005, REQ-PROD-014, REQ-SEC-008                           | delivered | [#2](https://github.com/temrax/temrax/pull/2)   |
| M0.3   | Checked platform texts                                                | REQ-SEC-008                                                                     | delivered | [#7](https://github.com/temrax/temrax/pull/7)   |
| M0.4   | `vcs-local` and the separate VCS and CI interfaces (contract package) | –                                                                               | delivered | [#3](https://github.com/temrax/temrax/pull/3)   |
| M0.5   | Suite format with the SPEC task type (contract package)               | –                                                                               | delivered | [#4](https://github.com/temrax/temrax/pull/4)   |
| M0.6   | Replay and acceptance of the mechanics foundation                     | –                                                                               | delivered | [#8](https://github.com/temrax/temrax/pull/8)   |
| M0.7   | Windows proof of process supervision                                  | –                                                                               | delivered | [#9](https://github.com/temrax/temrax/pull/9)   |
| M0.8   | Glossary                                                              | –                                                                               | delivered | [#5](https://github.com/temrax/temrax/pull/5)   |
| M0.9   | Architecture register in English                                      | –                                                                               | delivered | [#10](https://github.com/temrax/temrax/pull/10) |
| M0.10a | Runtime, evidence and adapter requirements                            | –                                                                               | delivered | [#12](https://github.com/temrax/temrax/pull/12) |
| M0.10b | Delivery, evaluation and product requirements and claims              | REQ-BENCH-010                                                                   | delivered | [#13](https://github.com/temrax/temrax/pull/13) |
| M0.11  | README and public presence                                            | REQ-DIST-012, REQ-PROD-020                                                      | delivered | [#14](https://github.com/temrax/temrax/pull/14) |
| M0.12  | Extraction tool and trial extraction (outside this repository)        | –                                                                               | delivered | outside this repository                         |
| M0.13  | Bootstrap reads hook paths through Git                                | –                                                                               | delivered | [#6](https://github.com/temrax/temrax/pull/6)   |
| M0.14  | Check texts as GitHub renders them                                    | REQ-SEC-008                                                                     | delivered | [#11](https://github.com/temrax/temrax/pull/11) |
| M0.15  | M0 acceptance record                                                  | –                                                                               | delivered | [#15](https://github.com/temrax/temrax/pull/15) |

M0.9 architecture register — reviewed 2026-11-30.

## M1

| ID     | Title                                                          | Requirements                                                                                                                 | Status    | PR                                              |
| ------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------- |
| M1.1   | Align the requirements register with M1                        | REQ-ROUTER-014, REQ-SEC-007, REQ-DIST-001, REQ-DIST-013, REQ-PROD-018, REQ-PROD-019, REQ-SEC-005                             | delivered | [#16](https://github.com/temrax/temrax/pull/16) |
| M1.2   | Router result contract                                         | REQ-CORE-001, REQ-CORE-002, REQ-CORE-003, REQ-CORE-004                                                                       | delivered | [#19](https://github.com/temrax/temrax/pull/19) |
| M1.3   | Package boundaries and dependency directions                   | REQ-CORE-008, REQ-DIST-004                                                                                                   | delivered | [#17](https://github.com/temrax/temrax/pull/17) |
| M1.7   | Windows native helper                                          | REQ-SUP-001                                                                                                                  | delivered | [#18](https://github.com/temrax/temrax/pull/18) |
| M1.4   | Core P1 interfaces and restricted access                       | REQ-CORE-001, REQ-CORE-002, REQ-CORE-003, REQ-CORE-004, REQ-CORE-008, REQ-CORE-009, REQ-CORE-010, REQ-CORE-011, REQ-CORE-013 | delivered | [#20](https://github.com/temrax/temrax/pull/20) |
| M1.5   | Configuration contract and loader                              | REQ-CONFIG-001, REQ-CONFIG-002, REQ-CONFIG-004, REQ-CONFIG-008, REQ-CONFIG-009                                               | delivered | [#21](https://github.com/temrax/temrax/pull/21) |
| M1.6   | POSIX and WSL process supervision                              | REQ-SUP-001, REQ-SUP-002, REQ-SUP-003, REQ-SUP-005                                                                           | delivered | [#22](https://github.com/temrax/temrax/pull/22) |
| M1.10  | Price catalog and cost estimate                                | REQ-PRICE-001, REQ-PRICE-002, REQ-PRICE-003                                                                                  | delivered | [#23](https://github.com/temrax/temrax/pull/23) |
| M1.11  | Router providers, billing and fallback                         | REQ-ROUTER-007, REQ-ROUTER-008, REQ-ROUTER-009, REQ-ROUTER-011, REQ-ROUTER-012, REQ-ROUTER-018, REQ-ROUTER-019               | delivered | [#24](https://github.com/temrax/temrax/pull/24) |
| M1.14  | Launchers and execution-adapter contract                       | REQ-ROUTER-014, REQ-ROUTER-017, REQ-CLIENT-008                                                                               | delivered | [#25](https://github.com/temrax/temrax/pull/25) |
| M1.12  | Router view and data release                                   | REQ-ROUTER-003, REQ-ROUTER-004, REQ-ROUTER-005, REQ-ROUTER-006, REQ-CLIENT-009                                               | delivered | [#27](https://github.com/temrax/temrax/pull/27) |
| M1.13  | Router result, verdict and QA job                              | REQ-ROUTER-001, REQ-ROUTER-002, REQ-ROUTER-010, REQ-ROUTER-015, REQ-ROUTER-016                                               | delivered | [#26](https://github.com/temrax/temrax/pull/26) |
| M1.18  | Release path and router library documentation                  | REQ-DIST-001, REQ-DIST-002, REQ-DIST-003, REQ-DIST-004, REQ-DIST-005                                                         | delivered | [#29](https://github.com/temrax/temrax/pull/29) |
| M1.7b  | Hidden console for supervised Windows jobs                     | REQ-SUP-001                                                                                                                  | delivered | [#30](https://github.com/temrax/temrax/pull/30) |
| M1.15  | CLI route and doctor, environment qualification                | REQ-CORE-005, REQ-CORE-010, REQ-ROUTER-001                                                                                   | delivered | [#28](https://github.com/temrax/temrax/pull/28) |
| M1.16a | Agents API function arguments as JSON objects                  | REQ-ROUTER-005, REQ-ROUTER-012                                                                                               | delivered | [#32](https://github.com/temrax/temrax/pull/32) |
| M1.16  | Router suite, product probes and P1 evidence                   | REQ-ROUTER-001, REQ-ROUTER-006, REQ-ROUTER-012, REQ-CLIENT-009, REQ-CORE-010, REQ-SEC-002, REQ-SUP-001                       | delivered | [#31](https://github.com/temrax/temrax/pull/31) |
| M1.17a | Job budget inside an API attempt                               | REQ-ROUTER-016                                                                                                               | delivered | [#34](https://github.com/temrax/temrax/pull/34) |
| M1.17b | Applicable rates in the budget bound and visible test fixtures | REQ-ROUTER-016, REQ-ROUTER-004                                                                                               | delivered | [#38](https://github.com/temrax/temrax/pull/38) |
| M1.12c | Request check without false refusals                           | REQ-ROUTER-003, REQ-ROUTER-004                                                                                               | delivered | [#37](https://github.com/temrax/temrax/pull/37) |
| M1.12b | Codex route with the real client                               | REQ-ROUTER-006, REQ-ROUTER-012, REQ-ROUTER-014, REQ-CLIENT-009, REQ-SEC-002                                                  | delivered | [#35](https://github.com/temrax/temrax/pull/35) |
| M1.17  | First pin, stage plan and pinned review starter                | REQ-DIST-006                                                                                                                 | delivered | [#33](https://github.com/temrax/temrax/pull/33) |
| M1.6b  | Stable claim 9 tests                                           | REQ-SUP-001                                                                                                                  | delivered | [#39](https://github.com/temrax/temrax/pull/39) |
| M1.19  | Cost bound per model response                                  | REQ-ROUTER-016                                                                                                               | delivered | [#40](https://github.com/temrax/temrax/pull/40) |
| M1.20  | Raise the pin to pin-2                                         | REQ-DIST-006                                                                                                                 | delivered | [#41](https://github.com/temrax/temrax/pull/41) |
| M1.21  | Cost bound from usage reported per response                    | REQ-ROUTER-016, REQ-ROUTER-019                                                                                               | delivered | [#44](https://github.com/temrax/temrax/pull/44) |
| M1.22  | Raise the pin to pin-3 and the router stage to required        | REQ-DIST-006                                                                                                                 | delivered | [#48](https://github.com/temrax/temrax/pull/48) |

## M2

| ID   | Title                                      | Requirements                                                                                                          | Status    | PR                                                                                               |
| ---- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------ |
| M2.2 | Journal, inbox, storage and privacy filter | REQ-OBS-002, REQ-OBS-006, REQ-OBS-007, REQ-OBS-009                                                                    | delivered | [#46](https://github.com/temrax/temrax/pull/46)                                                  |
| M2.1 | Observation contracts                      | REQ-OBS-002, REQ-OBS-003, REQ-OBS-005, REQ-OBS-006, REQ-OBS-009, REQ-OBS-011, REQ-OBS-012, REQ-SPEC-013, REQ-CORE-011 | delivered | [#43](https://github.com/temrax/temrax/pull/43)                                                  |
| M2.0 | Align the requirements register with M2    | REQ-CORE-011, REQ-OBS-007, REQ-OBS-013, REQ-SPEC-013                                                                  | delivered | [#42](https://github.com/temrax/temrax/pull/42)                                                  |
| M2.3 | Telemetry sources                          | REQ-OBS-005, REQ-CORE-011, REQ-SPEC-013                                                                               | delivered | [#45](https://github.com/temrax/temrax/pull/45), [#47](https://github.com/temrax/temrax/pull/47) |
| M2.4 | Valuation, analysis and predicate          | REQ-OBS-003, REQ-OBS-004, REQ-OBS-011, REQ-NFR-007                                                                    | delivered | [#49](https://github.com/temrax/temrax/pull/49), [#50](https://github.com/temrax/temrax/pull/50) |
| M2.5 | Report and `temrax observe`                | REQ-OBS-003, REQ-OBS-011, REQ-OBS-012, REQ-SPEC-013, REQ-CORE-005, REQ-PROD-002                                       | delivered | [#51](https://github.com/temrax/temrax/pull/51)                                                  |
| M2.6 | Isolation and P2 evidence                  | REQ-OBS-001, REQ-ROUTER-001                                                                                           | delivered | [#52](https://github.com/temrax/temrax/pull/52)                                                  |
| M2.7 | Observer into own use and pin-4            | REQ-DIST-006, REQ-OBS-003, REQ-OBS-004                                                                                | delivered | [#53](https://github.com/temrax/temrax/pull/53)                                                  |

## M3

| ID   | Title                                  | Requirements                                                                                                        | Status    | PR                                              |
| ---- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------- | ----------------------------------------------- |
| M3.0 | Register and terms for M3              | REQ-SLOTS-005                                                                                                       | delivered | [#54](https://github.com/temrax/temrax/pull/54) |
| M3.1 | Slot and resource contracts            | REQ-SLOTS-001, REQ-SLOTS-002, REQ-SLOTS-003, REQ-SLOTS-004, REQ-SUP-005, REQ-CORE-007, REQ-CORE-012, REQ-CONFIG-009 | delivered | [#55](https://github.com/temrax/temrax/pull/55) |
| M3.2 | `@temrax/slots`                        | REQ-SLOTS-001, REQ-SLOTS-003, REQ-SLOTS-004, REQ-SUP-005, REQ-NFR-004                                               | delivered | [#57](https://github.com/temrax/temrax/pull/57) |
| M3.3 | Resources `none` and `postgres-docker` | REQ-SLOTS-002, REQ-CORE-007, REQ-CORE-012                                                                           | delivered | [#56](https://github.com/temrax/temrax/pull/56) |
| M3.4 | `temrax slot`, doctor and P3 evidence  | REQ-SLOTS-001, REQ-SLOTS-002, REQ-SLOTS-003, REQ-SLOTS-004, REQ-SUP-005, REQ-CORE-005, REQ-NFR-004                  | delivered | [#58](https://github.com/temrax/temrax/pull/58) |
| M3.5 | Slots into own use and pin-5           | REQ-DIST-006, REQ-CONFIG-008, REQ-SLOTS-001, REQ-SUP-005                                                            | delivered | [#59](https://github.com/temrax/temrax/pull/59) |

## M4

| ID    | Title                                                                           | Requirements                                                                                                                          | Status      | PR                                              |
| ----- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------- |
| M4.0  | Register and terms for M4                                                       | REQ-STACK-009, REQ-STACK-010, REQ-BENCH-001, REQ-BENCH-004, REQ-BENCH-006, REQ-BENCH-007, REQ-BENCH-011                               | delivered   | [#60](https://github.com/temrax/temrax/pull/60) |
| M4.2a | Verify contracts: records and configuration version 4                           | REQ-CORE-002, REQ-CORE-003, REQ-CORE-004, REQ-CONFIG-008, REQ-CONFIG-009, REQ-VCS-007, REQ-VERIFY-004, REQ-VERIFY-006, REQ-VERIFY-016 | delivered   | [#61](https://github.com/temrax/temrax/pull/61) |
| M4.2b | Verify contracts: stack-adapter protocol, evidence interfaces and result format | REQ-CORE-007, REQ-STACK-001, REQ-STACK-004, REQ-STACK-006, REQ-STACK-009, REQ-VCS-007, REQ-VERIFY-018                                 | in_progress | [#63](https://github.com/temrax/temrax/pull/63) |
| M4.7  | `stack-node` and its runners                                                    | REQ-STACK-001, REQ-STACK-002, REQ-STACK-003, REQ-STACK-004, REQ-STACK-006, REQ-STACK-007, REQ-STACK-010                               | in_progress | [#64](https://github.com/temrax/temrax/pull/64) |
| M4.3  | Base plan, binding, approval and guards                                         | REQ-VERIFY-001, REQ-VERIFY-004, REQ-VERIFY-005, REQ-VERIFY-006, REQ-VERIFY-017, REQ-PROD-013, REQ-STACK-005, REQ-NFR-003              | delivered   | [#62](https://github.com/temrax/temrax/pull/62) |
