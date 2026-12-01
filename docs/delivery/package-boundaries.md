# Workspace packages and npm entry points

M1.3 adopts distribution record 0010, decision 20. Each building block has its own scoped package, including the independently installable `@temrax/router`. Package versions advance together, with exact internal versions in tarballs and matching `workspace:<version>` declarations during development. The CLI takes the unscoped name `temrax` so installation and invocation use the same name. The existing private adapter becomes `@temrax/vcs-local` and retains its contract and command subpaths. The bench and its suite format are private test infrastructure. This increment retains the private flag and version 0.0.0 throughout.

## Resolution and packing

A workspace manifest exports its TypeScript source entries so Node and the compiler can resolve imports directly in a clean checkout. Packed manifests use pnpm's `publishConfig` overrides for those same entries, selecting declarations for types and ES modules for execution. The CLI bin likewise changes from its source entry to compiled JavaScript. Ship compiled modules, declarations and required runtime assets, including the suite schema. A distribution build uses the pinned compiler, rewrites relative TypeScript extensions and preserves package specifiers. Release-time compiler comparison remains part of language record 0001, decision 7.

## Dependency checks

Discover the workspace packages and assign each to an explicit building block in the architecture register. The local VCS adapter is in row 3. The suite format is a private leaf of the bench, accessible to the bench only. Evaluate direct workspace declarations against the register, including dependencies, optional, peer and development declarations. An unknown package, invalid internal pin, same-layer back edge or unlisted target fails. Inspect direct source imports using TypeScript resolution, including type references, relative paths and literal dynamic imports. Require a declared runtime dependency and a public package entry for each cross-package source reference. Verify allowed, forbidden and missing declaration cases with temporary fixtures.

## Acceptance

Use a temporary staging workspace to build and pack the actual bench, suite format and VCS adapter with pnpm. Install their tarballs offline into a fresh external consumer. Run a mechanics replay through the packed bench, exercising both dependencies, the JSON asset and the adapter subprocess. Check the installed manifest pins and declarations and confirm Node loads JavaScript. This exercises the same interfaces as the source suite. Registry publication and release tagging are separate release operations.
