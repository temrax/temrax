# 0003 Client and execution adapters

## Status

The owner confirmed decisions 3, 9 and 10. The remaining decisions establish the adapter design.

## Context

Starting, ending a turn and waking on a child message, reporting, resuming, messaging and stopping depend on the client and version. An execution adapter manages the agent job.

## Decision

1. Agents remain in their clients, including desktop, CLI and cloud sessions for Claude and Codex. Temrax provides no separate agent platform.
2. Each client package (`client-claude` and `client-codex`) has a capability matrix. Generate its skill, agent profile, hooks, permission profiles and launch commands from that matrix.
3. Give each surface a row, including the CLI, desktop code tab, VS Code extension and Cowork. Record the MCP specification per version.
4. For a missing capability, the generated adapter names its substitute or reports `blocked`.
5. Direct orchestration requires ending a turn and waking on a child message. Version 1 uses no patched Codex core. Identify rule-based turn ending as a weaker guarantee.
6. One package stays assigned to one architect chat. For each child, the adapter records the package, phase, assignment, child ID, return channel, partial start and confirmed end across interruptions. Start a replacement only after confirmed STOP.
7. Use a hook, permission profile or connector with job files, `join` and `stop` to restrict an agent. The restricted writer takes a configurable list of directories.
8. Resolve model, provider family, client, domain role and technical launcher independently. The client selects the launcher by required permissions and controls. A launcher for writing jobs identifies the workplace, reachable STOP, confirmed end and return channel. Role keys are provider- and client-neutral. Advisor and co-author are role types and matrix capabilities.
9. Distinguish execution adapters by read or write capability, execution location, provider session and confirmed end. Billing and transport do not establish those capabilities. The adapter starts and stops processes through the supervisor.
10. Version 1 ships neither a custom VS Code extension nor a `.mcpb` extension for desktop chat.

## Consequences

Generate and commit the adapter files. `temrax doctor` checks client versions against the matrix. Claude SHIP reports a missing advisor at G4. In the Codex G4 workflow, the co-author decides before BUILD.

P5 specifies matrix format and substitutes and runs DEFINE and SHIP mechanics for each client. Consider a Codex SDK only after version 1 and only if it preserves the qualified read profile. Verify each surface's capabilities, MCP version and, on Windows, whether child jobs can detach from the client. A dedicated editor integration remains an owner decision after version 1.
