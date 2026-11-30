# 0001 Language and runtime

## Status

The owner confirmed all nine decisions.

## Context

Plans, approvals, receipts, verdicts and author sets have distinct states and bindings. Contributors need types that express these distinctions and a short path from editing a source file to running its tests.

## Decision

1. Use strict TypeScript with erasable syntax only (`erasableSyntaxOnly`).
2. Run development tools and tests directly on the `.ts` sources without a build. Use `node --test`.
3. Require `tsc --noEmit` in CI and at the gate.
4. Build JavaScript and declaration files only for npm distribution. Run the suite against the built package before every release.
5. Node 26 is the reference line. Support starts at Node 24.12. CI checks both lines. Develop against the lowest supported line of `@types/node`.
6. The harness and the user project select their Node versions independently. Run project tools with the project's Node.
7. Check with TypeScript 7.x. Build with 7.x if its declarations match those produced by 5.9.3, otherwise build with 5.9.3. `stack-node` uses the TypeScript API of the project's compiler.
8. Convert each component's boundaries and state types during extraction. Convert remaining files at their next substantive change and tests with their sources. Use `allowJs` for retained `.mjs` files and enable `checkJs` only without `strict`.
9. Single-file distribution remains an option after version 1.

## Consequences

Imports include file extensions. Non-erasable constructs such as enums are excluded. npm distribution needs a build. Test selection and budget counters recognize TypeScript. Boundary data still requires runtime validation. Add new LTS lines annually and drop each at end of life.

Delivery packages choose compiler options, test source and build exports across two packages, and sequence conversions. A router pilot at the start of P1 measures conversion effort. The Windows supervision proof determines whether a native helper is needed.
