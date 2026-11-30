# 0005 Public interfaces and artifact schemas

## Status

The owner confirmed decisions 1, 2, 4 and 5. Decisions 3 and 6–8 and the observer behavior in 4 establish the interface design.

## Context

Clients and adapters in other languages need stable entry points and readable artifact contracts. Every client has a shell.

## Decision

1. The `temrax` CLI is the primary contract. Its commands are `verify`, `gate`, `review`, `route`, `slot`, `observe`, `render` and `doctor`. Use `route` for the standalone router.
2. Add an MCP facade over the same functions, initially for restricted launchers. Version 1 uses stdio only and opens no network port. Retain the existing JSON-RPC protocol until both clients' MCP specifications have been checked.
3. `schema` holds versioned JSON schemas for configuration, contract head, report, `result.json` with diff hash, observer event, verification base plan, plan scaffold, plan approval, step record, green record, dispatch and step.
4. On reading a message or file across a process or file boundary, validate it against its schema. This includes adapter responses, approvals, receipts, `result.json`, job files and MCP input. Never use invalid content or an unknown version. Block on every path that provides protection, including verification, the gate, the router, approvals and verdicts. The observer excludes the record and reports a measurement gap.
5. JSON Schema defines the contract. TypeScript types cannot replace runtime validation.
6. Named extension interfaces cover stack and runner, resource and slot backend, provider and execution, client, VCS and CI, marker and evidence storage, telemetry source and observer storage destination.
7. Where a client or platform capability matrix applies, an adapter names its substitute for a missing capability or reports `blocked`.
8. Version-check each undocumented external format, including rollouts, transcripts and beta APIs, and contract-test it against recorded samples. On unknown versions the router blocks and the observer reports the gap.

## Consequences

The MCP SDK is deferred beyond version 1. Configuration is itself a schema artifact. At `result.json`, P1 decides between generated types and hand-written types tested against the schema, and establishes the versioning rule. Additional fields, CLI switches, a separate merge command, validator dependency and the applicability of the stack contract to other adapters remain open. Verify the MCP version per client.
