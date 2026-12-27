For maintainers of Temrax. You do not need this page to use it.

# Workspace packages and npm entry points

Each building block has one scoped package, including the independently installable `@temrax/router`. Versions advance together. The CLI uses `temrax` for installation and invocation. Packages remain private at 0.0.0. The schema's document version is independent.

| Workspace package after the cut                   | Public entries within that name                  |
| ------------------------------------------------- | ------------------------------------------------ |
| `temrax` (formerly `@temrax/cli`)                 | The `temrax` executable                          |
| `@temrax/vcs-local` (formerly `@temrax/adapters`) | Root local adapter, `./merge-command` subprocess |
| `@temrax/vcs-github`                              | Root GitHub adapter of single-user mode          |
| `@temrax/suite-format`                            | Root validator and `./task-v1.schema.json`       |
| `@temrax/bench`                                   | Root replay                                      |

The VCS and CI contracts and their refusal class live in the kernel at `@temrax/core/vcs`, because the first domain consumers, `review` and `gate`, need them ([design note](../design/vcs-contracts.md)). `@temrax/vcs-local` and `@temrax/vcs-github` implement them as row-3 adapters. Domain packages take adapters as parameters, the entry layer and the bench supply them, and the dependency table alone decides who may declare an adapter.

## Resolution and packing

Workspace exports and the CLI bin point to source. During `pnpm pack`, compile from the package's sources with the pinned compiler, `packages` as the common source root and an empty temporary output directory. Sibling source imports resolve as in development. Copy only the requested package's emitted subtree into its fresh distribution folder. Emitted modules under `dist/src` find sibling modules as JavaScript and the schema at `dist/task-v1.schema.json`. Package-name imports remain intact. pnpm's `publishConfig` selects JavaScript, declarations and the compiled bin for consumers. Compiler comparison belongs to the release procedure in record 0001, decision 7.

## Dependency checks

Read the allowed targets from the architecture register for each discovered workspace component. The root is tooling, the local VCS adapter belongs to row 3, and the bench alone may use the private suite-format leaf. Reject unknown components, intra-row edges, and unlisted targets in dependency, optional, peer and development fields. Each internal pin is `workspace:<version>` matching the common package version. Use direct compiler resolution records for source imports, re-exports, types and literal dynamic imports. Inspect literal module-resolution calls used to load subprocesses too. Cross-package source imports require a declared production dependency and public entry. A transitive dependency counts only against its immediate importer.

## Acceptance

Pack the real packages in a fresh temporary staging workspace with source files and manifests only. Install all tarballs together with npm offline, an empty cache and no dependency overrides in a separate consumer. Verify every export and bin target, exact dependency pins, built declarations and absence of source code. Run the installed CLI and replay a mechanics case through the bench, validator and adapter subprocess. Release tooling handles publication after phase acceptance.
