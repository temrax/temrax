# 0004 Stack and runner adapters

## Status

The owner confirmed decisions 8–10 and the shipped stacks. The remaining decisions establish the adapter design.

## Context

Projects differ in path rules, test graphs, tools and capture conditions. Evidence reuse requires identical effective inputs.

## Decision

1. The verification core is stack-independent. A stack adapter supplies path classes and layout, test kinds, affected tests, plan groups, fixed obligations, runner qualification, input bindings, case evidence and inventory, build and static steps, test commands and report parsers, a capture-environment fingerprint, and contract and register data.
2. JUnit XML is the minimum test-result format. Each runner's parser supplies case and attachment evidence.
3. A selection failure yields `UNKNOWN`. For an unmapped change, run broadly or block as configured by `verify.unknown`. Never interpret failure as an empty selection.
4. Identify an obligation by its members, runner, command and effective inputs and outputs. A display name alone cannot establish identity.
5. The core owns the journal, receipt and original-result validation. For each obligation the adapter binds members, runner, command, profile, sources, data and outputs with provenance. Unresolved inputs require a fresh approved execution.
6. Qualify the runner for each obligation. Image obligations require proven capture conditions and measurements require exclusive resources. Missing qualification blocks that obligation alone. Image evidence covers only the image obligation.
7. Runner plugins own runner-specific evidence. `runner-playwright` supplies image evidence, capture context, engine list and `crossBrowser`. `runner-node` supplies the read trace.
8. The three support tiers are generic execution, stack awareness and qualification for evidence reuse. Even the first supplies the minimum format and case inventory. A run without usable results or cases cannot be green. An adapter cannot assign its own tier. Tier three applies only after test-bench acceptance, with the supporting evidence cited in both the capability matrix and the report.
9. Version 1 exchanges only JSON data, with no callbacks. Include the version in the header and validate data against its schema when reading.
10. An out-of-process adapter runs with harness permissions and provides no sandbox. Load its command, interpreter and dependencies only from protected configuration or the base. The candidate must never supply them.
11. `buildSteps()` and `staticChecks()` return command, arguments, working directory and outputs as data. The core executes them through the supervisor.

## Consequences

The Python example must produce a plan without Playwright. Tier one offers neither impact-based selection nor reuse. Node project tools use the project's Node and compiler. A missing required check blocks the merge. Version 1 ships Node with Vitest and Playwright, Python with pytest and the adapter for project test commands.

A project of any other technology names its own test commands and their reports in the configuration of the base. The adapter `command` runs them as tier one. A new technology needs a preset for `temrax init` and, where its tool writes another format, a report reader. It needs no new adapter. See [project test commands](../../design/test-commands.md).

P4 determines functions per tier, the core/plugin boundary, selection method and the stdio protocol with its first consumer. Whether Python is that consumer and whether dynamic readers are an acceptable residual risk remain open.
