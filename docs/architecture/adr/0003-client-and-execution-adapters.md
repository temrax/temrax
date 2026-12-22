# 0003 Client and execution adapters

## Status

Accepted. The 2026-12-14 amendment replaces the client matrix and generated adapters with a project instruction and a run on each supported surface.

## Context

A client reads the project's instructions and invokes the CLI. An execution adapter manages the job. A working launcher in one shell provides no evidence about another surface.

## Decision

1. Keep agents in their own desktop, CLI or cloud sessions.
2. Install the shared instructions in `AGENTS.md` through `temrax init`. Keep client-specific imports, restrictions and copies of the shared commands in the files that client reads.
3. Record the client, surface and version with each run. Determine capabilities from observed behavior. A version is descriptive.
4. Report a missing capability and its effect on the run.
5. Use stock clients. Disclose when ending a turn or waking on a child message depends on a text rule.
6. Track routed work across interruption and resumption. A replacement may start only after the previous worker's end is confirmed.
7. Restrict routed reviewers to the authorized view and read profile. SPEC requires no separate writer. The QA engineer runs read-only on the base and the order and writes nothing.
8. Resolve the role, model profile, provider and launcher separately. A writer needs a workspace, a way to stop, evidence of termination and a return channel.
9. Execution adapters declare read or write access, execution location, provider session and confirmed end. They start and stop processes through the supervisor.
10. Version 1 ships neither a custom VS Code extension nor a `.mcpb` extension for desktop chat.

## Consequences

A client run qualifies only the surface used. Record the time from installation to the first green merge, every human intervention and any gaps. The absence of a router provider limits which jobs the client can run through Temrax.
