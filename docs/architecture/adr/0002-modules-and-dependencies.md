# 0002 Modules and dependency directions

## Status

The owner confirmed decisions 6, 7, 10, 11 and 14 and the aligned wording of 12. The remaining decisions establish the module design.

## Context

Tools that can run independently need explicit import directions. Project knowledge, delivery procedure and job execution have separate owners.

## Decision

1. The core gets all stack, client, provider and project details through interfaces and configuration.
2. The packages are `schema`, `core`, `verify`, `gate`, `slots`, `supervisor`, `router`, `review`, `pricing`, `observer`, `client-claude`, `client-codex`, VCS and CI adapters, stack and runner plugins, `process-pack` and the `temrax` CLI. The test bench adds `bench`, `vcs-local` and `owner-sim`.
3. `schema` supplies the contracts checked at each boundary. `core` owns configuration, layers, Git helpers, word counts, budgets and the framework for guards.
4. Product test knowledge, `pathTags`, `routes`, workspaces and static checks belong in the project's stack plugin outside Temrax.
5. The router, verification core and observer each work without `process-pack`.
6. `review` sits above `router`. The router has no dependency on DEFINE, SHIP or the gate.
7. `supervisor` sits below the router and slots. The router has no dependency on slots.
8. The router runs without the observer. Verification recognizes observation only by its declared namespace.
9. The router and observer share `pricing`.
10. TypeScript and Playwright dependencies belong in `stack-node` and `runner-playwright` respectively. The core imports neither.
11. Extract the router, observer, slots, verification and procedure package in that order. The gate follows verification. The storage destination and slot backend interfaces belong in the first increment of their respective components.
12. The router depends only on `schema`, `core`, `supervisor` and `pricing`. It takes the schema-validating configuration loader from `core`.
13. Build the project-specific stack plugin in the private export workspace and keep it in the private test suite. Leave the independently maintained installation unchanged.
14. The [dependency table](../README.md#building-blocks-and-permitted-dependencies) is exhaustive. Each row may depend only on the listed earlier rows. Domain components in rows 5–10 import no adapter. The entry layer supplies adapters. The gate depends on verification and review, which cannot import the gate. Only the bench and entry layer may depend on the observer. No domain component imports the procedure package.

## Consequences

Remove coupling during private export. Introduce the replacement interfaces for team operation in the first increment. Delivery packages decide their internal layout, names and how to enforce the dependency table. npm package boundaries remain open. The supervisor is scheduled for P1 and review and gate for RG. The delivery package assigns the MCP facade and runtime validation to phases.
