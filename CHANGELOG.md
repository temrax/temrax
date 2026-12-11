# Changelog

All notable changes to the published Temrax packages are recorded here: the CLI `temrax` and the
`@temrax/*` packages it ships with. Each release gets a section `## <version>` with the date of its
tag; a release of 0.x may break compatibility only in a new minor version, and every break names
how to move over. Nothing has been published yet; the first version to publish is 0.4.0.

Every release section carries the four release items of REQ-DIST-013: the guarantees, each labelled
as mechanics (enforced and tested) or as a text rule (a rule people and agents follow, not
enforced), the non-promises, the qualified environments and the gaps.

## Unreleased

### Breaks

- `temrax route --config-dir` now takes `security.providerData` from the repository's base commit
  (M1.S1e, REQ-SEC-003). Commit the [release](docs/design/config-v6-provider-data.md#the-release-of-a-route)
  in the project's version-6 configuration. An installation release alone gives `provider_data_missing`.
- The router sends only under the project's data release (`@temrax/router`, row M1.S1b,
  REQ-SEC-003). A configuration of versions 1 to 5, or of version 6 without
  `security.providerData`, sends nothing any more: every job is refused with
  `provider_data_missing` before any probe or call, and a provider or operation the release does
  not name with `provider_data_unreleased`. To move over, raise the configuration to version 6
  and release each provider of `models` for its operations and sides
  ([configuration version 6](docs/design/config-v6-provider-data.md)). There is no grace period.
- Static checks need pnpm's lockfile (`@temrax/stack-node`, row M7.6n). The type check, the
  build, the format check and the lint name their tool (TypeScript, Prettier, ESLint) by its
  identity in `pnpm-lock.yaml`, and a run binds it to the installed package before the step runs. A
  project without a pnpm lockfile of version 9 (npm's `package-lock.json`, Yarn's lockfile, another
  lockfile version, or one outside the form the adapter reads) plans no static checks any more:
  `checkSteps` names `launcher_unknown`, and `temrax verify` answers `adapter_refused` with
  `detail.checks: { reason: "launcher_unknown", target: "pnpm-lock.yaml" }` (the queue run's job P
  with `checks`). To move over, keep the
  project on pnpm's lockfile version 9; npm's `package-lock.json` version 3 follows before 0.5.0.
  Every static step's identity changes once, so stored plan approvals are given again.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| The gate discloses each weaker guarantee in its result, its decision record and its report: "same-family review" when a counted first code review was eligible only through the explicitly configured single-family mode, "non-strict read review" when a counted review ran under the explicitly allowed non-strict read profile, and "observing: no merge guarantee" for every decision of an observing gate | Mechanics | [gate](docs/design/gate.md) |
| An acceptance counts only from a listed approver and only for the accepted head, its tree, the contract and the image that lands | Mechanics | [gate](docs/design/gate.md) |
| The person at the interactive `temrax gate accept` is the approver the acceptance names (single-user mode) | Text rule | [gate](docs/design/gate.md) |
| In single-user mode `temrax gate` merges a pull request only on an open decision of a required gate judged in the same run and still current, through the VCS adapter bound to the decided base, head and tree; an observing gate never merges, and no option of the command skips a check | Mechanics | [gate command](docs/design/gate-command.md) |
| `temrax gate accept` writes an acceptance only at a terminal, for the account typed there and only when the base lists it as an approver; no option names the account or answers in advance | Mechanics | [gate command](docs/design/gate-command.md) |
| The operator names the delivery's contract to `temrax gate` (single-user mode); the gate checks that it is its package's latest authorized revision and the one the green record is bound to, not that it is the pull request's package | Text rule | [gate command](docs/design/gate-command.md) |
| On GitHub in single-user mode, `temrax gate` judges the merge commit of the tip of the base branch and the head, computed locally, and the adapter only puts the decided head into the merge queue, bound to that head; it never merges directly. Entries ahead in the queue can change what lands; the queue's own required check verifies that | Mechanics | [vcs-github](docs/design/vcs-github.md) |
| On GitHub in single-user mode, records and reports stay in the local records repository; the adapter writes nothing to GitHub but the enqueue | Mechanics | [vcs-github](docs/design/vcs-github.md) |
| The router sends to a provider only under the project's data release: nothing without one, nothing to a provider or for an operation it does not name, only the sides and files it releases to that provider, attachments only where released | Mechanics | [configuration version 6](docs/design/config-v6-provider-data.md) |

## 0.4.0

The first release. It takes over everything since the start of the repository. Versions 0.1.0 to
0.3.0 were skipped: nothing was published under them, and the first published version is 0.4.0. The
release set is the CLI `temrax` and `@temrax/router` with every workspace package they depend on,
in one version: 19 packages, listed below. `@temrax/bench`, `@temrax/suite-format` and `@temrax/vcs-local` are
workspace packages outside the release set and are not published.

The release commit also carries the first parts of the next milestone, which landed on `main`
before the version was set. They are mixed content of this release, not a promise of review or
gate:

- The version control and CI contracts in `@temrax/core`, with the local adapter bound to the
  base, the head and the tree of a merge. They are interfaces and a local implementation; they add
  no merge guarantee.
- Configuration version 5 (`review`, `mergeGovernance`, `operation.mode` and `contractRef`;
  versions 1 to 4 still load) and the verify contract head version 2 with the contract store. They
  are readers, schemas and storage; nothing in this release decides a merge from them.
- The router debts: the recorded probe exception, the guarded version call of a client and the
  wait for the native job slot.
- The tests of the Python keeper on the Windows host: a host skip applies only to the tests that
  compile a toy executable.

### Packages

- `temrax`, the command line:
  - `route` runs one router job standalone and writes its `result.json`.
  - `doctor` qualifies the host: the supervisor's helper with one supervised job, the native
    launcher, clients, the WSL distribution, jobs whose end is not confirmed, slot state, verify
    state and the remembered read-profile qualifications.
  - `observe` journals the telemetry of a repository on this host and writes its observation
    report.
  - `slot` runs a command in a load slot or the exclusive window of this host, with `status`,
    `cancel`, `reap` and the operator's release.
  - `verify` plans, approves and runs the verification of a checkout against its base, with
    recheck, the aggregate run and the CI shard job.
  - `gate`, `review` and `render` answer `command_not_in_phase`.
- `@temrax/router`: one operation (`review`, `qa`, `role`) routed to a model through the providers
  `openai-agents-api`, `claude-cli` and `codex-cli`, with a billing rule, a fallback only on
  unavailability, key names from configuration and redacted key values. The OpenAI channel runs the
  Responses API without storage and keeps the job budget from the usage reported per model
  response. A review view built from verified Git objects with visible omissions; the data release
  (exclusions, secret patterns, read profiles, profile probe) holds on every route, billing switch
  and fallback. The Codex CLI runs under the read confinement `strict` (the default, with a
  remembered qualification) or the opt-in `non-strict`. `result.json` per job, verdict and finding
  parsing, and the `qa` writing job under the restricted-writer rule.
- `@temrax/schema`: the versioned readers of every boundary: `result.json` v1, configuration,
  observer events and journal entries, verify plans, step records, green records, markers and
  results, the stack protocol and the CI dispatch and shard results.
- `@temrax/core`: the restricted-access rule, router result readers, external-format dispatch,
  environment-probe orchestration, the configuration loader, and the interfaces of execution,
  observation, VCS, CI and stacks.
- `@temrax/pricing`: the dated price catalog shared by routing and observation, the cost estimate
  and the valuation of observed usage.
- `@temrax/supervisor`: supervised jobs with a confirmed end on Windows, Linux and WSL; one
  versioned helper per user and platform in the helper store, checked before every call. On
  Windows the keeper is `keeper.py`, run by the unchanged, signed `python.exe` of the pinned
  CPython embeddable runtime; nothing is compiled on the user's host.
- `@temrax/keeper-win32-x64`: the platform package of the Windows keeper, an optional dependency
  of the supervisor that npm installs on Windows x64 only. It carries `keeper.py` and the files of
  the CPython embeddable runtime 3.15.2, unchanged; the supervisor checks each against its pinned
  SHA-256 before every start and refuses any other file.
- `@temrax/slots`: N load slots and one exclusive window per state location; protected runs go
  through the supervisor, and after a crash only `reap` releases a slot.
- `@temrax/verify`: verification in the evidence context: the base plan, impact selection, plan
  approval as a Git object, the start rule, checker provenance, the mixed-change guard, execution
  with its journal, reuse of original results, case growth, whole verification runs with their
  green record, the recheck, the marker store and the aggregate run.
- `@temrax/observer`: the local inbox, journal and storage of observation events with the privacy
  filter, their analysis, and the observation report per stream.
- `@temrax/telemetry`: versioned telemetry adapters that read client records into observer events.
- `@temrax/resources`: the resource providers `none` and `postgres-docker`.
- `@temrax/ci-github-actions`: the CI adapter for GitHub Actions (dispatch, run lookup, shard
  results and evidence) and the CI-artifact destination of the evidence store.
- `@temrax/stack-node` and `@temrax/stack-python`: the stack adapters for Node and Python projects
  (`describe`, `layout`, `affected`, `steps`, `inventory`, `evidence`).
- `@temrax/runner-node`, `@temrax/runner-vitest`, `@temrax/runner-playwright` and
  `@temrax/runner-pytest`: the runner plugins, each read through the runner's own JUnit report,
  with its case inventory; image evidence only for an image obligation.
- Release tooling: the shipped packages carry `.js` and `.d.ts`; the build compares the
  declarations of TypeScript 7 with those of 5.9.3; a dry run shows exactly what a publish would
  ship. The release-candidate path packs, runs the packed suite on Node 24.12 and 26, proves on
  Windows that a clean install starts the keeper, records the tarball digests and publishes
  nothing; the platform package's runtime is fetched at pack time by its pinned digest. Publishing
  runs from CI through npm trusted publishing and skips a version npm already holds with the
  checked digest.

### Guarantees

<!-- prettier-ignore -->
| Guarantee | Kind | Evidence |
| --- | --- | --- |
| Claim 5: under the `strict` read confinement (the default), excluded data never leave the host on any route or operation, and all allowed data arrive | Mechanics | [router evidence](docs/delivery/router-evidence.md) |
| Claim 19: a missing key stops all calls; `subscription-only` never calls an API; a read-only review falls back only on unavailability; a writing job restores before a fallback | Mechanics | [router evidence](docs/delivery/router-evidence.md) |
| Claim 9: a process tree ends only on a confirmed end, and an unconfirmed end blocks replacement | Mechanics | [router evidence](docs/delivery/router-evidence.md), [Windows keeper proof](docs/delivery/windows-python-keeper-proof.md) |
| The Windows keeper runs only when `keeper.py` and every runtime file equal their pinned SHA-256; any other file is refused before reservation | Mechanics | [record 0017](docs/architecture/adr/0017-platform-scope-and-installation.md), amendment of 2026-12-06 |
| Claim 10: at most N load slots and one exclusive window; after a crash only `reap` releases a slot | Mechanics | [slots evidence](docs/delivery/slots-evidence.md) |
| Claims 7 and 20: observation never blocks or alters verification evidence, and the observer stores no prompts or answers | Mechanics | [observer evidence](docs/delivery/observer-evidence.md) |
| Claim 8: no boundary uses invalid content or an unknown version | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Claims 2, 3, 4, 11 and 18: a stale or unbound plan starts nothing; evidence is reused only for identical inputs; impact selection misses no failure in the mandatory set; checkers come from outside the candidate; a run without usable results cannot be green | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Claim 14: the core supports a second stack | Mechanics | [verify evidence](docs/delivery/verify-evidence.md) |
| Every published tarball passed the suite on Node 24.12 and 26 and the Windows install proof, and its digest is recorded in the release run | Mechanics | [releasing](docs/delivery/releasing.md) |
| A first code review comes from a model family other than every author; review rounds and time limits | Text rule | claim 17, assessed after version 1 |

### Non-promises

- No merge guarantee: `review` and `gate` are not in this version, so claims 1 and 6 are not
  offered. The first parts of the next milestone in this release (the version control and CI
  contracts, configuration version 5 and the contract head version 2 with the contract store, the
  router debts, the keeper tests) promise neither a review nor a gate.
- Claim 9 does not promise that no process survives every failure: an unconfirmed end costs
  availability, never a false green. Deliberate interference by the workload, privilege
  separation and multi-user hosts stay outside the contract.
- Under the opt-in `non-strict` read confinement of the Codex CLI the reviewer can read the host's
  file system, and claim 5 does not hold for its jobs.
- Costs and times are correct only within the declared measurement coverage; missing data are
  reported as gaps (claim 13), not estimated.
- No release claims normal installation (record 0017, decisions 12 and 18): see the gaps.
- Hardened hosts (a `noexec` helper store, fapolicyd, IMA appraisal, an App Control policy without
  a rule for the runtime's signer) are not qualified environments.
- A 0.x minor version may break compatibility.

### Qualified environments

- Node.js 24.12 or later on the 24 line, and 26.

<!-- prettier-ignore -->
| Environment | Status |
| --- | --- |
| Windows x64 (Windows 11, Windows Server 2025) | Claim 9 cases pass in hosted CI and on a Windows 11 host with Smart App Control enforced, with the keeper on the pinned CPython runtime from a checkout; a clean install of the release's tarballs starts the keeper in hosted CI |
| Linux x64 | Claim 9 cases pass in hosted CI with the keeper compiled at first start |
| WSL2 with Windows interop disabled | Claim 9 cases pass in a local run with the keeper compiled at first start |
| Linux arm64, Linux containers | Implemented, not qualified |
| Windows on arm64, WSL1, WSL2 with interop enabled, macOS | Refused before reservation with a named reason |

### Gaps

- Windows is not a qualified environment in the sense of record 0017, decision 6: the table above
  names what has run, and the gap below names what has not.
- Linux compiles its keeper at first start with a local `cc` and the C library headers (record
  0017, decisions 12 and 18); `temrax doctor` checks the compiler. Until prebuilt Linux helpers
  ship, no release claims normal installation.
- The Windows install proof of a release (a clean install on a hosted runner starts the keeper for
  one supervised job) is a smoke test, not the qualification of record 0017, decision 6: the claim
  9 cases with the shipped package on hosted Windows Server, on Windows 11 with Smart App Control
  enforced, and under an enforced App Control for Business policy have not run.
- macOS is refused before reservation (`unsupported-platform`); the supervisor has no macOS branch
  yet.
