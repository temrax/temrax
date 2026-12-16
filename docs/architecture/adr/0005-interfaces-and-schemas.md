# 0005 Public interfaces and artifact schemas

## Status

Accepted. The 2026-12-14 amendment keeps the CLI as the client interface for version 1.

## Context

Clients and adapters in other languages need stable entry points and readable artifact contracts. Every client has a shell.

## Decision

1. The `temrax` CLI is the primary contract. The [1.0 compatibility list](../../delivery/compatibility.md) names its commands, flags, configuration keys and published record versions. Use `route` for the standalone router.
2. Version 1 exposes no MCP interface. Clients invoke the same CLI through their shell.
3. `schema` holds versioned JSON schemas for configuration, contract head, report, `result.json` with diff hash, observer event, verification base plan, plan scaffold, plan approval, step record, green record, dispatch and step.
4. On reading a message or file across a process or file boundary, validate it against its schema. This includes adapter responses, approvals, receipts, `result.json` and job files. Never use invalid content or an unknown version. Block on every path that provides protection, including verification, the gate, the router, approvals and verdicts. The observer excludes the record and reports a measurement gap. Amendment (2026-12-11): for a record written by a client, a line outside the closed reading is the gap; a client version never decides (record 0013, decisions 5 and 11).
5. JSON Schema defines the contract. TypeScript types cannot replace runtime validation.
6. Named extension interfaces cover stack and runner, resource and slot backend, provider and execution, client, VCS and CI, marker and evidence storage, telemetry source and observer storage destination.
7. Probe the capability needed for the operation. If it is absent, report the missing capability and its effect.
8. Version-check each undocumented external format, including rollouts, transcripts and beta APIs, and contract-test it against recorded samples. On unknown versions the router blocks and the observer reports the gap. Amendment (2026-12-11): this applies to the formats Temrax writes and declares itself. A client's rollouts and transcripts are read by structure and contract-tested against recorded samples; the client version is a stored attribute and decides nothing, and the observer reports a line outside the reading as a gap (record 0013, decisions 5 and 11). A protective path qualifies a client by a behavior probe, never by a version number.

## Consequences

A client needs a shell to use the CLI. Configuration, stored evidence and adapter responses remain versioned artifacts. Adding a client does not require a new protocol.
