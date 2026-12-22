# JavaScript and TypeScript (Jest, Yarn and Bun)

`temrax init` configures JavaScript and TypeScript projects that use Jest, Yarn or Bun through
[project test commands](../design/test-commands.md). Existing npm (`package-lock.json` v3) and
pnpm (`pnpm-lock.yaml` v9) projects that use `node --test`, Vitest or Playwright keep the
[Node stack adapter](../../packages/stack-node/README.md) unchanged.

## Supported setups

| Tool or package manager                                       | Setup written by `temrax init`                                                                                                                                       | Report format                        |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Jest (npm, pnpm, Yarn, Bun as PM)                             | `npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json`                                                                        | `jest-json` (built-in)               |
| Yarn Classic (v1) and Yarn Berry (`nodeLinker: node-modules`) | Uses `npx --no-install` for Jest, Vitest or Playwright, and `node` for `node --test`                                                                                 | `jest-json` or `junit-xml`           |
| Bun (`bun test`)                                              | `bun test --reporter=junit --reporter-outfile={reports}/bun.xml`                                                                                                     | `junit-xml` (built-in)               |
| Jest alongside Playwright                                     | One command for Jest and one for `npx --no-install playwright test --reporter=junit --retries=0 --forbid-only --update-snapshots=none --output={reports}/playwright` | `jest-json` and `junit-xml` (stdout) |

Workspaces (`package.json` `workspaces` array or `{ "packages": [...] }`, or `pnpm-workspace.yaml`)
are supported:

- With a root `jest.config.*` or `package.json#jest`, Jest runs once from the project root. When a
  workspace member also has its own Jest configuration, the root configuration must declare
  `projects`; otherwise `temrax init` refuses and names the member configuration.
- Without a root Jest configuration, `temrax init` appends `--projects <member>...` for each
  workspace member that configures or declares Jest.
- When Vitest is configured only in workspace members, `temrax init` writes one Vitest command per
  member (`--root <member> --config <config>`) with its own report file. When both root and member
  have Vitest configurations, the root configuration must declare `projects` or `workspace`.
- Playwright configurations at the root and in workspace members each receive their own command
  with `--config=<member>/<config>`, a unique step name, and a dedicated `--output={reports}/<name>`
  folder outside the checkout.
- `bun test` discovers tests across all workspace packages from the project root.
- **Task runners** (`turbo run test`, `lage test`, `nx run-many -t test`, `pnpm -r test`,
  `yarn workspaces foreach ... run test`, `npm run test --workspaces`, and same-manifest
  `npm-run-all` / `run-s` / `run-p`) are expanded statically instead of starting the task runner.
  Temrax writes one direct runner command per matching workspace member (up to 32 commands; more
  than 32 refuses with the exact count).
- **`&&` chains** (including single-hop `node --run <script>` and package-manager script calls)
  emit one command per link when every link resolves to a known runner. When a chain includes a
  build or check step (such as `tsc` or `pnpm run build`), `temrax init` refuses and names that
  step explicitly rather than dropping it.
- **Workspace members with their own `scripts.test`** (Vitest, Jest, Playwright, `node --test`, or
  `bun test`) receive their own folder-scoped command (`--root <member>`, `--config <member>/...`,
  or member-prefixed paths) instead of refusing.
- **Variables in front:** `NODE_ENV=test` (inline or via `cross-env`) in front of Jest or Vitest is
  accepted because both runners set `NODE_ENV=test` themselves in Temrax's clean environment. Any
  other fixed environment assignment (such as `TZ=UTC`, `ENV=web`, or `TEST_BACKEND=1`), any
  withheld variable (such as `NODE_OPTIONS`), and `dotenv` wrappers are refused with their name and
  manifest path.
- Script arguments in `scripts.test` that select configurations, projects, folders, or files (such
  as `--config`, `--selectProjects`, or test paths) are kept in the generated command; harmless
  interactive or display flags (`--watch`, `--reporter`, `--coverage` when no coverage threshold is
  configured) are dropped, and conflicting gate flags (such as `--coverageThreshold`,
  `--coverage` with configured thresholds, or `--update-snapshots=all`) are refused.
- Additional `test:*` / `test-*` / `test_*` scripts that invoke a test runner with a configuration
  not already covered by the emitted commands, as well as workspace members containing test files
  without a covering runner or script, are refused with their path. Subset-only scripts (such as
  `--project app` or `--changed`) are accepted when an emitted command already runs the full suite.

## Excluded setups (refused at `temrax init`)

`temrax init` refuses unsupported setups early rather than writing a configuration that fails
during delivery:

- **Yarn Berry Plug'n'Play (`pnp`)** and **`nodeLinker: pnpm`**. Set `nodeLinker: node-modules` in
  `.yarnrc.yml`, or pass `--test-command` and `--test-reports` explicitly.
- **Competing lockfiles** (for example `yarn.lock` beside `package-lock.json`). Keep one lockfile.
- **`bunfig.toml` with `[test.reporter] junit = "..."`**. Bun ignores `--reporter-outfile` when
  `bunfig.toml` fixes a JUnit path and writes inside the checkout. Remove that entry or configure
  `--test-command` and `--test-reports` explicitly.
- **Other runners and dynamic selection:** Mocha, AVA, Karma, Jasmine, Tap, Cypress, WebdriverIO,
  uvu, Tape, QUnit, `@web/test-runner`, Nightwatch, TestCafe, CodeceptJS, Cucumber, `@hapi/lab`,
  Deno, dynamic task-runner filters (`--affected`, `--since`, git-range or dependency-graph
  `--filter`), non-default fixed environment variables (`TZ=UTC`, `ENV=web`, `TEST_BACKEND=1`),
  `dotenv` wrappers, `||`/`;`/`|` shell operators, more than 32 expanded commands, and nested
  non-workspace `package.json` projects with tests. Pass `--test-command` and `--test-reports`
  directly.

## Discovery limits

- Folders holding dependencies, examples, or test data (`node_modules/`, `vendor/`, `third_party/`,
  `fixtures/`, `examples/`, `samples/`, `docs/`, `testdata/`) are skipped when looking for nested
  JavaScript projects.
- If a repository tracks JS/TS test files (`*.test.*`, `*.spec.*`, `__tests__/*`) without a
  recognized runner or `scripts.test`, `temrax init` refuses instead of silently passing them over.

## Report reading (`jest-json`)

Jest writes its native JSON report with `--json --outputFile={reports}/jest.json`, so no extra
package such as `jest-junit` is required.

- Failed assertions, suite-level failures with empty `assertionResults` (TypeScript compile errors,
  syntax errors, top-level throws, worker `process.exit(0)`), failed snapshots (`--ci`), and
  top-level failure flags (`success: false`) always mark the run red.
- Zero executed tests (including `--passWithNoTests`) and suites with only `test.skip` or
  `test.todo` cases are blocked (`no_results`), never green.
- Cases that passed only after `jest.retryTimes()` (`invocations > 1` or non-empty `retryReasons`)
  count as passed and are named as flaky.

## Caches, daemons, environment and Windows

- **Caches and daemons:** `--no-cache` disables Jest's transform and Haste caches; `--no-watchman`
  prevents spawning a Watchman daemon; `--ci` prevents writing new snapshots into the checkout.
  `bun test` keeps no test-result cache and starts no background daemon.
- **Environment:** Jest, Vitest, `node --test` and Bun need no extra variables. When Playwright is
  included, `temrax init` adds `PLAYWRIGHT_BROWSERS_PATH` to `evidence.stack.environment`.
- **Windows:** `temrax` resolves `npx` to `npx.cmd` (never `npx.ps1`, avoiding PowerShell script
  policy refusals) and runs `bun.exe` directly. None of the preset arguments use characters refused
  for Windows `.cmd` scripts.
- **Known limit:** Neither Jest nor `bun test` has a CLI flag equivalent to Playwright's
  `--forbid-only`. A committed `test.only` runs only the focused tests and can exit 0.
