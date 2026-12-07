# 0010 Distribution and packaging

## Status

The owner confirmed decisions 1, 2, 4–8 and 12–21. Decisions 3 and 9–11 establish the distribution design. Decision 20 is a recommendation to P1. The npm package boundaries remain open. Record 0017 amends decision 5 and the platform sentence of the consequences.

## Context

A public repository needs its own history, checked handovers and a release procedure distinct from code visibility.

## Decision

1. Temrax starts from a cut-off snapshot in its own repository. The owner maintains the separate line independently. There is no migration scenario, porting handbook or replay against that line.
2. Publication is an immediate project goal.
3. Identify the export by its full cut-off commit SHA. A tag is optional. Use an export list, redact and check before each commit, and transfer files without history. Separate project rules in the private export workspace.
4. Use Apache-2.0, the project name Temrax, brand TEMRAX and CLI `temrax`. The repository is public from its first commit. Keep provenance private.
5. Distribute npm packages with JavaScript and declarations, and the native helpers as prebuilt packages per platform (record 0017). Build only for distribution and run the suite against the built packages before each release.
6. Pin every new dependency, check its license and justify it. Keep TypeScript in `stack-node` and Playwright in `runner-playwright`, outside the core.
7. Defer the MCP SDK, Codex SDK and single-file distribution beyond version 1.
8. Version 1 ships neither a custom VS Code extension nor a `.mcpb` extension for desktop chat.
9. Version 1 excludes a patched Codex core.
10. Public CI runs only the project's synthetic suite. Private project trees, contracts, references and model responses stay in the private suite on the host.
11. Before P1, deliver the technology scaffold first (`tsconfig`, `tsc --noEmit`, `node --test`, CI on both Node lines), then the mechanics foundation of the bench and the Windows proof. The scaffold and mechanics foundation can precede the cut-off. P1 needs the extraction. npm build and publication arrive with the first release.
12. Separate four locations. Read the input only at its selected commit. Keep the export workspace, the repository public from the first commit, and the private bench suite separate.
13. Make one raw extraction at the cut-off for all phases. Clean each part in the export workspace and develop it in the public repository. Only redacted files enter that repository. Never publish the export history, which contains unredacted material.
14. Use one manifest rule per path with category (`AS-IS`, `REFACTOR`, `PORT`, `REDESIGN`, `NEW`, `DEFER`, `EXCLUDE`), target, phase and reason. Export non-excluded entries from commit objects, excluding environment and credential files. Reconcile the provisional 140-row manifest against the change list at the cut-off.
15. Redaction uses a search list of 16 classes with pattern, level and rule, plus a product vocabulary generated at the cut-off. Keep the private-name portion within the private export boundary and run it locally.
16. Accept the raw extraction by SHA reproducibility and manifest completeness. At each handover check gitleaks, the search list, fixtures, suite and phase evidence. At first release check the whole history, name and owner authorization.
17. After the cut-off, Temrax does not automatically track external changes. Each adoption requires an owner decision. Its path depends on the state of the manifest row.
18. A push makes code visible. A release requires a version tag, npm package and owner authorization. A provider-terms check is not a prerequisite for pushing subscription code or for release.
19. Use 0.x until version 1. Starting at P1, each accepted phase gets a minor version (M1–M7 correspond to 0.1–0.7). Pin the release candidate's `-rc` tag first and release the same commit. Never move tags. Introduce breaks only in milestone minors, with compatible patches between them. Version 1 acceptance yields 1.0.0. From then on SemVer covers CLI, configuration schema, published schemas, adapter interfaces and `@temrax/router`. Schemas have independent versions. Raise the pin through a rule PR independently of the npm release.
20. P1's contract package decides the boundaries. The recommendation is one `@temrax/<component>` package per component in the dependency table, lockstep versions, exact internal pins and `temrax` as the CLI. Prove installation across real package boundaries.
21. After phase acceptance, a tooling release PR produces the candidate. CI tests that exact package on both Node lines and builds with 5.9.3 if the declarations differ. Check history as in decision 16. Supply the guarantee table (mechanics or text rule), non-guarantees, qualified environments and gaps for the release scope. Pin the `-rc` tag. On owner authorization, tag and publish from CI at that same commit. The router is the first installable component, at 0.1.0 after P1, including subscription routes. It requires complete M1 acceptance, three Temrax PRs using the candidate, and a second review and independent probe for each changed protective function.

## Consequences

The owner sets the cut-off at the start of M1 after a trial extraction. Use a main commit with green CI and no source tag. The commit determines the resolved paths, while the path rules remain stable. The private export and suite are separate local repositories without remotes, backed up locally. Public CI uses the general list. The complete search runs locally. Keep the deferred core patch in the raw extraction. SPEC belongs to the procedure package.

The GitHub and npm organizations are named `temrax`. Publish no placeholder before the trademark search. Complete the search before the first npm package. Use the existing account with a protected noreply address. The rights holder is The Temrax Authors. Record 0017 sets the target platforms. Releases name the qualified versions and platforms.

Note of 2026-12-07: the trademark search that this record requires before the first npm package is complete, and the owner cleared the name TEMRAX as the product mark.

Temrax development uses pnpm workspaces and Prettier. User projects have no pnpm requirement. Delivery packages settle export tooling, cross-package exports, release tooling, changelog format and CI publication. The startup procedure applies until the procedure package can be used.
