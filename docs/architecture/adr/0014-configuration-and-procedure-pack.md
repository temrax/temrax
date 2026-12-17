# 0014 Configuration and the delivery procedure

## Status

Accepted. The 2026-12-14 amendment replaces generated project files and planning checks with a short procedure and an initializer. The 2026-12-17 amendment restores the QA engineer.

## Context

Projects have their own instructions and security settings. Installing a shared procedure must preserve both.

## Decision

1. Use one `temrax.config.json` file with a JSON schema.
2. Apply package defaults, project configuration and permitted per-run overrides in increasing precedence.
3. Use `temrax init` to set up a single-user project. Keep shared instructions in a marked block of `AGENTS.md`. Preserve existing project text and settings. A second run leaves the files unchanged.
4. Have `temrax doctor` report the block's presence and probe the environment. Missing instructions alone cannot block a command. Record client versions as attributes.
5. Keep the English procedure within 500 words, including Markdown. Test the installed text against that budget.
6. State the project's owner reservations in the instructions. A draft pull request with the package ID first in the title records a single user's order. Teams retain their authorized contract heads.
7. The router, verification core and observer remain usable independently.
8. Use the same English instructions for every client. Client files contain only the necessary imports and settings.
9. The router uses its section of the project configuration. A standalone installation can supply routing settings. The project whose data is sent must authorize that release.
10. Offer SPEC to divide an order into usable deliveries and DEFINE to describe public interfaces and protective behavior. Both are text guidance. For changes in the project's harm set, a QA engineer plans the tests before the build. Its role text, led by a fixed reasoning intent, and a default test concept ship inside the package as the QA job's instructions. A project may replace the test concept. SHIP covers implementation, required review, verification and landing.
11. Keep repository text, evidence and state identifiers in English. Use the configured language when speaking to the owner. Keep historical owner statements private. Record new decision-bearing authorizations verbatim with an English translation. Screen public text.

## Consequences

Review the instructions in the project diff. The gate enforces the configured checks on the proposed change. The effect of planning guidance on delivery quality remains unmeasured.
