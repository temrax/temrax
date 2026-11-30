# 0014 Configuration and the rendered procedure package

## Status

The owner confirmed decisions 8 and 11 and SPEC's inclusion, scope, entry point and mandatory use in 10. The remaining implementation form of SPEC is proposed. The other decisions establish the configuration design.

## Context

Procedure text interpreted by agents needs templates, layers and word budgets. Executable code uses interfaces.

## Decision

1. Use one `temrax.config.json` file with a JSON schema.
2. Precedence increases from package defaults, through procedure package, project configuration and project overlay (owner rules and additional briefs), to per-run overrides.
3. Render text in advance. `temrax render` uses layers 2–4 to generate the files agents read, including `DELIVERY.md`, roles, briefs, adapters, hooks and profiles. Commit the output.
4. `temrax doctor` checks drift between templates and rendered files, client versions against the capability matrix, and effective read profiles with disposable files.
5. `process-pack` contains text templates and default budgets. Give templates a few descriptive placeholders. Count words on rendered text.
6. Make fixed values configurable, including contract, register and report formats. Store these artifacts in English. Only owner-facing text follows `locale`. Role keys contain no provider or client names.
7. The router, verification core and observer are each usable without the procedure package.
8. Provide English and German versions of the procedure package. English is the source. Generate the German owner-facing texts from it and accept them at the test bench.
9. The router uses its own section and schema in the one file. Standalone, it reads a file containing only its required sections (record 0006, decision 10). P1 delivers the loader and schema validation in `core` with layers 1, 3 and 5. Layers 2 and 4 arrive with the procedure package in P5.
10. Version 1 ships SPEC with the procedure package as a phase of the delivery procedure before DEFINE, with its own `SPEC` entry point. It belongs to the existing bounded context. Raw input and milestone orders always pass through SPEC. SPEC is optional for individual small packages already cut and for fixes. The architect records the reason for the choice and favors SPEC in doubt. The proposed implementation provides instructions, cut sheet and rule templates plus client adapter entry points. It adds no package or layer.
11. Use English for code, documentation, ADRs, requirements, templates, PR text and commits from the first commit. Generate the German texts from English templates and accept them at the bench. Create new artifacts in English and translate adopted files at handover in the private export workspace. Private analyses may remain German as provenance. Raw requirements may use any language. Owner instructions, discussions, questions and final chat reports use the configured owner language. Normalized requirements, agent communication, internal prompts, contracts, rules, roles, tests, evidence, issues and persisted reports use English. Keep historical owner statements private. In contracts, reports and decision records, record a new decision-bearing authorization, merge decision or requirement decision verbatim with its English translation. Otherwise paraphrase with a reference. Screen all text. The gate and observer evaluate fixed English state and verdict identifiers. Display them and all owner-facing texts in the configured `locale`. Agent rules, roles and briefs are English only.

## Consequences

Rendered files belong in the user's repository. Product test knowledge stays in its stack plugin, and tool budgets apply to the project. P5 exercises DEFINE and SHIP mechanics per client. No effect of SPEC has been established. Delivery packages settle configuration sections, template boundaries and placeholders, budgets, per-run overrides, and SPEC's configuration key, columns, word limits and role.
