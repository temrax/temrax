# Architecture register

Reviewed 2026-11-30.

After handover, this English register is authoritative for delivery package contracts. Cite the record number and decision number together. Each record's status distinguishes owner decisions, established architecture and proposals. The consequences identify questions left to delivery packages.

## Principles

1. The core accesses stack, client, provider and project details only through interfaces and configuration.
2. Project knowledge stays in a stack plugin outside Temrax.
3. Strict TypeScript and Node LTS are independent of the product stack.
4. JUnit XML is the minimum format for test results.
5. Render the text agents read in advance.
6. The router and gate block on unknowns. Measurement never blocks work or changes verification evidence.
7. When reading a message or file across a process or file boundary, validate it against its versioned JSON schema.
8. Temrax uses qualified components in its own development, measures that work with its observer, and supports each change and each claim of effect with measurements at the bench or in use.

Apply the [coding standards](../clean-code.md) to new and changed code. Apply them to code adopted unchanged at its next substantive change.

Every Temrax HTML surface follows the [HTML style guide](../brand/TEMRAX-HTML-Styleguide.md).

## Decision records

The references in the last column connect related decisions. Their order does not define a build sequence.

| Record | Subject                                                                                                     | Related records              |
| ------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 0001   | [Language and runtime](adr/0001-language-and-runtime.md)                                                    | –                            |
| 0002   | [Modules and dependency directions](adr/0002-modules-and-dependencies.md)                                   | 0001                         |
| 0003   | [Client and execution adapters](adr/0003-client-and-execution-adapters.md)                                  | 0002, 0005, 0007             |
| 0004   | [Stack and runner adapters](adr/0004-stack-and-runner-adapters.md)                                          | 0002, 0005, 0015             |
| 0005   | [Public interfaces and artifact schemas](adr/0005-interfaces-and-schemas.md)                                | 0001, 0002                   |
| 0006   | [Standalone router](adr/0006-standalone-router.md)                                                          | 0002, 0005, 0007, 0009, 0014 |
| 0007   | [Job lifecycle and process supervision](adr/0007-job-lifecycle-and-supervision.md)                          | 0001, 0002                   |
| 0008   | [Persistence and state](adr/0008-persistence-and-state.md)                                                  | 0002, 0005                   |
| 0009   | [Security and trust boundaries](adr/0009-security-and-trust-boundaries.md)                                  | 0004, 0005, 0006, 0011       |
| 0010   | [Distribution and packaging](adr/0010-distribution-and-packaging.md)                                        | 0001, 0002                   |
| 0011   | [Operating modes and merge gate](adr/0011-operating-modes-and-gate.md)                                      | 0004, 0006, 0008, 0009, 0012 |
| 0012   | [VCS and CI adapters](adr/0012-vcs-and-ci-adapters.md)                                                      | 0005, 0008                   |
| 0013   | [Fail-open observation](adr/0013-fail-open-observer.md)                                                     | 0002, 0005                   |
| 0014   | [Configuration and the delivery procedure](adr/0014-configuration-and-procedure-pack.md)                    | 0002, 0003, 0005             |
| 0015   | [Test bench and acceptance evidence](adr/0015-test-bench.md)                                                | 0012, 0013                   |
| 0016   | [Self-hosting and control stages](adr/0016-self-hosting-and-stages.md)                                      | 0005, 0009, 0010, 0011, 0014 |
| 0017   | [Platform scope, lifecycle guarantees and normal installation](adr/0017-platform-scope-and-installation.md) | 0007, 0009, 0010             |
| 0018   | [Live project page](adr/0018-live-project-page.md)                                                          | 0008, 0009                   |

## Building blocks and permitted dependencies

The nine bounded contexts are Evidence, Routing, Review, Merge governance, Observation, Delivery procedure, Execution, Evaluation and Pricing. The shared kernel consists of `schema` and `core`. The entry layer supplies the adapters. This table defines the allowed dependencies in record 0002, decision 14.

| Row | Building block                                                           | May depend on                                                                    |
| --- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| 1   | `schema`, `keeper-win32-x64`, `keeper-darwin-arm64`, `keeper-darwin-x64` | None                                                                             |
| 2   | `core`                                                                   | `schema`                                                                         |
| 3   | Stack, runner, VCS, CI, provider, resource and telemetry adapters        | `schema`, `core`                                                                 |
| 4   | `supervisor`                                                             | `schema`, `core`, `keeper-win32-x64`, `keeper-darwin-arm64`, `keeper-darwin-x64` |
| 4   | `pricing`                                                                | `schema`, `core`                                                                 |
| 5   | `slots`                                                                  | `schema`, `core`, `supervisor`                                                   |
| 6   | `router`                                                                 | `schema`, `core`, `supervisor`, `pricing`                                        |
| 7   | `review`                                                                 | `schema`, `core`, `router`                                                       |
| 8   | `verify`                                                                 | `schema`, `core`, `supervisor`, `slots`                                          |
| 9   | `gate`                                                                   | `schema`, `core`, `verify` (recheck), `review` (record)                          |
| 10  | `observer`                                                               | `schema`, `core`, `pricing`                                                      |
| 11  | `client-claude`, `client-codex`                                          | `schema`, `core`, `supervisor`                                                   |
| 12  | `process-pack`                                                           | `schema`, `core`                                                                 |
| 13  | `owner-sim`                                                              | `schema`, `core`                                                                 |
| 14  | `bench`                                                                  | Rows 1–13                                                                        |
| 15  | CLI (including `render` and `doctor`) and MCP facade                     | Rows 1–14. No component depends on the entry layer.                              |
