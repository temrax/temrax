# JavaScript and TypeScript (Jest, Yarn, Bun and monorepos)

`temrax init` configures JavaScript and TypeScript projects through
[project test commands](../design/test-commands.md). Existing single-package npm
(`package-lock.json` v3) and pnpm (`pnpm-lock.yaml` v9) projects that use `node --test`, Vitest or
Playwright keep the [Node stack adapter](../../packages/stack-node/README.md) unchanged.

## Running project scripts through the package manager

When a `package.json` defines a test script, `temrax init` runs that script through the project's
package manager and appends only the report flags for its test runner. The package manager's shell
handles environment assignments (`TZ=UTC`, `cross-env`, `NODE_OPTIONS`), loaders (`dotenv -e`), and
each workspace member's working directory.

| Package manager                             | Root script invocation                 | Workspace member invocation                              | Notes                                                                                                                                                                                                         |
| ------------------------------------------- | -------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **npm**                                     | `npm --silent run <script> -- <flags>` | `npm --silent --workspace=<dir> run <script> -- <flags>` | `--` is required so npm forwards runner flags                                                                                                                                                                 |
| **pnpm**                                    | `pnpm --silent run <script> <flags>`   | `pnpm --silent --filter ./<dir> run <script> <flags>`    | Uses `--dir <dir>` when `pnpm-workspace.yaml` is absent; prepends `--config.manage-package-manager-versions=false` when `packageManager` declares pnpm 10 or newer so offline runs never try to download pnpm |
| **Yarn Classic (v1)**                       | `yarn --silent run <script> <flags>`   | `yarn workspace <pkg> run <script> <flags>`              | Member Playwright uses direct `npx --no-install playwright` (Yarn 1 workspace output prints a banner to `stdout`)                                                                                             |
| **Yarn Berry (`nodeLinker: node-modules`)** | `yarn run <script> <flags>`            | `yarn workspace <pkg> run <script> <flags>`              | Omits `--silent` (rejected by Yarn 4); `@yarnpkg/shell` also supports POSIX `VAR=val` on Windows                                                                                                              |
| **Bun**                                     | `bun --silent run <script> <flags>`    | `bun --silent --cwd <dir> run <script> <flags>`          | Runs `bun test`, Jest, Vitest or Playwright scripts                                                                                                                                                           |

**Trust:** because `temrax` runs the project's script through its package manager, the script text
comes from the change under test rather than the protected base, the same as Maven and Gradle build
files; the exit code and at least one passed test in the report still gate every run.

**Windows shell limit:** on Windows, a script with a POSIX environment prefix such as `TZ=UTC` fails
in the shell of npm, pnpm, and Yarn Classic (the project's own shell limit); `temrax init` does not
refuse it because the same configuration runs on Linux.

**External prerequisites:** projects whose test scripts load an untracked `.env` file or expect a
local database or services still set up cleanly and fail loudly until those prerequisites exist;
`temrax init` prints a one-line note when it detects `dotenv` or Compose/Prisma/Drizzle files.

### Runner flags and empirical fallbacks

- **Jest (`jest-json`):** appends `--ci --no-cache --no-watchman --json --outputFile={reports}/<name>.json`.
- **Vitest (`junit-xml`):** appends `--run` (when the script omits it), `--reporter=junit`, and
  `--outputFile={reports}/<name>.xml`.
- **Playwright (`junit-xml`, `stdout`):** appends `--reporter=junit --retries=0 --forbid-only --update-snapshots=none --output={reports}/<name>`
  and adds `PLAYWRIGHT_BROWSERS_PATH` to `evidence.stack.environment`.
- **Bun (`junit-xml`):** appends `--reporter=junit --reporter-outfile={reports}/<name>.xml`.
- **Mocha (`junit-xml`):** appends `--reporter xunit --reporter-options output={reports}/<name>.xml`.
  Mocha loads `.mocharc.*` and `package.json#mocha` (including TypeScript loaders such as
  `node-option: ["import=tsx"]` or `--require ts-node/register`) and multiple spec folders. Built-in
  terminal reporters (`spec`, `dot`, `tap`, ...) are overridden cleanly by `--reporter xunit`; custom
  or third-party reporters, `--reporter-options` / `reporter-option`, `--watch`, `--dry-run`,
  `--pass-on-failing-test-suite`, or a bare `--` separator refuse with a copyable Mocha example.
- **`node --test` (`junit-xml`):** appends `--test-reporter=junit --test-reporter-destination={reports}/<name>.xml`
  for bare or flag-only scripts. Because Node ignores `--test-reporter` placed after positional file
  or glob arguments, unwrapped `node --test <paths>` scripts keep direct `node` execution (and
  wrapped ones refuse).

## Config-only setups, workspaces, chains and task runners

Setups without a `scripts.test` entry keep direct commands byte for byte:

- **Jest:** `npx --no-install jest --ci --no-cache --no-watchman --json --outputFile={reports}/jest.json`
  (adding `--projects <member>...` when only workspace members configure Jest). If both root and a
  member without its own script configure Jest, the root configuration must declare `projects`.
- **Vitest:** `npx --no-install vitest run ...` at root or `--root <member> --config <config>` per
  member. If both root and a member without its own script configure Vitest, the root configuration
  must declare `projects` or `workspace`.
- **Playwright:** `npx --no-install playwright test ...` at root and `--config=<member>/<config>`
  per member.
- **Bun:** `bun test --reporter=junit --reporter-outfile={reports}/bun.xml` across all workspace
  packages from the project root.
- **Mocha:** `npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml`
  at root or in each workspace member's folder.

Workspaces (`pnpm-workspace.yaml` or `package.json#workspaces`, with `pnpm-workspace.yaml` taking
precedence) support:

- **Task runners and script patterns (never started):** `turbo [run]`, `lage [run]`, `pnpm -r` /
  `--recursive` / `--filter`, `bun run --filter`, same-manifest `pnpm run "/^test:.*/"` regex
  patterns, and `npm-run-all` / `run-s` / `run-p` are expanded statically into one package-manager
  command per matching test script (plus Turbo `//#<task>` root tasks), up to 32 commands (more than
  32 refuses with the exact count). Pure lint/format/typecheck scripts matched by a regex pattern
  are skipped when at least one test script matches. Only plain package names and folder filters are
  accepted; dynamic filters (`--affected`, `--since`, `...` dependency graphs) refuse by name.
- **`&&` chains and hops:** unquoted `&&` chains and same-manifest script hops (`node --run`,
  `npm/pnpm/yarn/bun run`) emit one command per link when every link resolves to a known runner
  (including `vp test [run]`). A build or check link (`tsc`, `eslint`, `pnpm run build`,
  `turbo run build`) or a test runner followed by another command refuses by name.
- **Secondary `test:*` scripts and Vitest browser projects:** dev-only scripts (`--watch`, `--ui`,
  `-u`), `:local` duplicates, and non-test check scripts (`test:typecheck`, `test:lint`) are skipped
  when the main suite covers them; secondary type/build scripts (`test-dts`) and separate Vitest
  browser/E2E scripts (`test-e2e`) are reported under `notRun` rather than aborting setup; where a
  Vitest configuration defines a separate browser project, `temrax init` selects the unit project
  script (`test-unit` / `test:unit`) or unit `--project` flags and names the browser project under
  `notRun`; `test:coverage` replaces the base command when the runner config sets coverage
  thresholds; packages with only `test:*` scripts (and no `test` script) are discovered directly.

## Excluded setups (refused at `temrax init`)

`temrax init` refuses unsupported setups early with a copyable `--test-command` example:

- **Contradicting flags** in a test script (`--watch`, `--watchAll`, `--ui`, `-u`, `--outputFile`,
  `--reporter`, `--test-reporter`, `--update-snapshots=all`).
- **Unhandled orchestrators:** `nx`, `yarn workspace` / `yarn workspaces`, and `npm --workspaces`
  (none of our reference monorepos required them; pass `--test-command` and `--test-reports`).
- **Yarn Berry Plug'n'Play (`pnp`)** and **`nodeLinker: pnpm`**. Set `nodeLinker: node-modules` in
  `.yarnrc.yml`.
- **Competing lockfiles** at the root or inside workspace members.
- **`bunfig.toml` with `[test.reporter] junit = "..."`**, which overrides `--reporter-outfile`.
- **Other runners and syntax:** AVA, Karma, Jasmine, Tap, Cypress, WebdriverIO, uvu, Tape,
  QUnit, `@web/test-runner`, Nightwatch, TestCafe, CodeceptJS, Cucumber, `@hapi/lab`, Deno,
  `||`/`;`/`|` shell operators, more than 32 commands, and nested non-workspace `package.json`
  projects with tests.

## Discovery limits

- Folders holding dependencies, examples, or test data (`node_modules/`, `vendor/`, `third_party/`,
  `fixtures/`, `examples/`, `samples/`, `docs/`, `testdata/`) are skipped when looking for nested
  JavaScript projects.
- Committed JS/TS test files (`*.test.*`, `*.spec.*`, `__tests__/*`) in the root or a workspace
  member without a covering runner or script are refused instead of silently skipped.
- A JavaScript folder with `package.json` and no tests is reported under `notCovered` instead of
  being omitted silently.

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
- **Windows:** `temrax` resolves `npm`, `pnpm`, `yarn`, and `npx` to their `.cmd` launchers (never
  `.ps1`) and runs `bun.exe` directly. Script names, workspace package names, and appended arguments
  are checked against Windows `.cmd` unsafe characters.
- **Known limit:** Neither Jest nor `bun test` has a CLI flag equivalent to Playwright's
  `--forbid-only`. A committed `test.only` runs only the focused tests and can exit 0.
