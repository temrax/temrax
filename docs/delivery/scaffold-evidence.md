# Technology scaffold acceptance

[M0.1](https://github.com/temrax/temrax/pull/1) delivered the scaffold at `c473ede`. That commit
identifies the suite recorded here, including the CLI entry test in
`packages/cli/test/cli-name.test.ts`. The `main` baseline for this record is `2f9d092`.

## Checks and environment

The scaffold uses a strict `tsconfig.json` with erasable TypeScript syntax. After
`pnpm install --frozen-lockfile`, `static` runs Prettier through `pnpm format:check` and
`tsc --noEmit` through `pnpm typecheck`. `test (24.12)` and `test (26)` run `node --test`
against the TypeScript sources through `pnpm test`. The scaffold test checks that the sole CLI
entry is named `temrax` and points to the entry module. `secrets` scans the full Git history
with gitleaks 8.30.1.

The four CI jobs ran on Linux with GitHub-hosted `ubuntu-latest` runners. The test matrix used
Node 24.12.0, the lowest supported version, and 26.13.1, the reference version. `static` used
Node 26.13.1. At the accepted PR head, the `static` log records Ubuntu 26.04 and GitHub Actions
runner version 2.338.2. The local secret-scan case used the same version of gitleaks and the CI
command in a disposable clone.

The `main` ruleset (ID `28387440`) required `static`, `test (24.12)`, `test (26)` and `secrets`,
all bound to the GitHub Actions app (integration ID `15368`), before M0.1 merged. PR #1 reported
each as required. At the `main` baseline for this record, the same ruleset also requires
`windows-proof`. The [baseline run](https://github.com/temrax/temrax/actions/runs/46532759132)
passed all five jobs.

## Deliberate failures

The [red CI run](https://github.com/temrax/temrax/actions/runs/46446729872) used commit `f013349`.
The three intentional CI faults were reverted in `aa0c00d`.

| Check       | Where                  | Deliberate fault                                  | Observed result                                                                                      |
| ----------- | ---------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Format      | `static` in CI         | Double quotes in `packages/cli/src/main.ts`       | Prettier warned on the file and the formatting step failed.                                          |
| Types       | `static` in CI         | Assigned a string to a variable typed as `number` | `TS2322`. The type step ran after the format step failed and also failed.                            |
| Test        | Both Node jobs in CI   | Changed the CLI name to `temrax-red-case`         | Both jobs failed with an `AssertionError`. The actual name was `temrax-red-case`, expected `temrax`. |
| Secret scan | Local disposable clone | Committed a generated GitHub token pattern        | Exit 0 on clean history. With the pattern committed, exit 1 with one `github-pat` finding.           |

## CI results and durations

Durations are elapsed job times from GitHub Actions. The red run's `secrets` job succeeded.

| Run                                                                                       | Result             | `static` | `test (24.12)` | `test (26)` | `secrets` |
| ----------------------------------------------------------------------------------------- | ------------------ | -------: | -------------: | ----------: | --------: |
| [Deliberate faults](https://github.com/temrax/temrax/actions/runs/46446729872), `f013349` | Failed as intended |     24 s |           17 s |        13 s |       7 s |
| [PR #1 head](https://github.com/temrax/temrax/actions/runs/46448185677), `4187d5d`        | All four passed    |     15 s |           19 s |        19 s |       7 s |
| [M0.1 on main](https://github.com/temrax/temrax/actions/runs/46449123698), `c473ede`      | All four passed    |     19 s |           17 s |        13 s |       6 s |

## Open coverage

The negative secret-scan result is local evidence. PR #1 cites the pre-push hook and GitHub push
protection as the reasons for keeping the case local. A later revert would leave the pattern in
the history that CI scans. The local scan duration and any push-protection outcome for the test
pattern are unrecorded. The scaffold test covers the CLI entry name and target. The mechanics
replay and Windows process supervision have separate acceptance records.
