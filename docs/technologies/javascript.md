# JavaScript and TypeScript (Jest, Yarn, Bun and monorepos)

`temrax init` configures JavaScript and TypeScript projects through
[project test commands](../design/test-commands.md). Existing single-package npm
(`package-lock.json` v3) and pnpm (`pnpm-lock.yaml` v9, without `pnpm-workspace.yaml`) projects
that use `node --test` or a static Playwright config keep the
[Node stack adapter](../../packages/stack-node/README.md) unchanged; Vitest, dynamic Playwright
configs (such as `process.env`), and workspace projects always write explicit test commands.

## Running project scripts through the package manager

When a `package.json` defines a test script, `temrax init` runs that script through the project's
package manager and appends only the report flags for its test runner. The package manager's shell
handles environment assignments (`TZ=UTC`, `cross-env`, `NODE_OPTIONS`), loaders (`dotenv -e`), and
each workspace member's working directory.

| Package manager                             | Root script invocation                 | Workspace member invocation                              | Notes                                                                                                                                                                                                           |
| ------------------------------------------- | -------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **npm**                                     | `npm --silent run <script> -- <flags>` | `npm --silent --workspace=<dir> run <script> -- <flags>` | `--` is required so npm forwards runner flags                                                                                                                                                                   |
| **pnpm**                                    | `pnpm --silent run <script> <flags>`   | `pnpm --silent --filter ./<dir> run <script> <flags>`    | Uses `--dir <dir>` when `pnpm-workspace.yaml` is absent; prepends `--config.manage-package-manager-versions=false` when `packageManager` declares pnpm 10 or newer so offline pnpm 10 runs do not download pnpm |
| **Yarn Classic (v1)**                       | `yarn --silent run <script> <flags>`   | `yarn workspace <pkg> run <script> <flags>`              | Member Playwright uses direct `npx --no-install playwright` (Yarn 1 workspace output prints a banner to `stdout`)                                                                                               |
| **Yarn Berry (`nodeLinker: node-modules`)** | `yarn run <script> <flags>`            | `yarn workspace <pkg> run <script> <flags>`              | Omits `--silent` (rejected by Yarn 4); `@yarnpkg/shell` also supports POSIX `VAR=val` on Windows                                                                                                                |
| **Bun**                                     | `bun --silent run <script> <flags>`    | `bun --silent --cwd <dir> run <script> <flags>`          | Runs `bun test`, Jest, Vitest or Playwright scripts                                                                                                                                                             |

**pnpm 11 offline note:** `--config.manage-package-manager-versions=false` stops standalone pnpm 10
from downloading a different `packageManager` version offline; pnpm 11 ignores that option without
error and replaced it with `pmOnFail`, so offline hosts running pnpm 11 against a different
`packageManager` version need matching pnpm installed or `pnpm_config_pm_on_fail=ignore`.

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

- **Jest (`jest-json`):** appends `--ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/<name>.json`
  (omitting `--ci` when the script explicitly passes `--ci=false` or `--no-ci`, and overriding any
  `bail` setting in `jest.config.*` or `package.json#jest` so red runs keep every failed test name).
- **Vitest (`junit-xml`):** appends `--run` (when the script omits it), `--reporter=junit`, and
  `--outputFile={reports}/<name>.xml`.
- **Playwright (`junit-xml`, `stdout`):** appends `--reporter=junit --retries=0 --forbid-only --update-snapshots=none --output={reports}/<name>`
  and adds `PLAYWRIGHT_BROWSERS_PATH` to `evidence.stack.environment`.
- **Bun (`junit-xml`):** appends `--reporter=junit --reporter-outfile={reports}/<name>.xml`.
- **Mocha (`junit-xml`):** appends `--reporter xunit --reporter-options output={reports}/<name>.xml`.
  Mocha loads `.mocharc.*` and `package.json#mocha` (including TypeScript loaders such as
  `node-option: ["import=tsx"]` or `--require ts-node/register`) and multiple spec folders, and
  unwraps `nyc` and `c8` coverage wrappers around known runners. Built-in terminal reporters
  (`spec`, `dot`, `tap`, ...) are overridden cleanly by `--reporter xunit`; custom or third-party
  reporters, `extends` / dynamic `require` / `import` / object spreads in `.mocharc.*`,
  `--reporter-options` / `reporter-option`, `--watch`, `--dry-run`,
  `--pass-on-failing-test-suite`, or a bare `--` separator refuse with a copyable Mocha example.
- **`node --test` (`junit-xml`):** appends `--test-reporter=junit --test-reporter-destination={reports}/<name>.xml`
  for bare or flag-only scripts. Because Node ignores `--test-reporter` placed after positional file
  or glob arguments, unwrapped `node --test <paths>` scripts keep direct `node` execution (and
  wrapped ones refuse).

## Config-only setups, workspaces, chains and task runners

Setups without a `scripts.test` entry keep direct commands byte for byte:

- **Jest:** `npx --no-install jest --ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/jest.json`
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

- **Task runners, script hops, and regex patterns (never started):** `turbo [run]`, `lage [run]`,
  `pnpm -r` / `--recursive` / `--filter`, `bun [run] --filter`, `npm [run] <task> --workspaces` /
  `--workspace`, `pnpm -w` / `--workspace-root`, `npm --prefix <dir>` / `pnpm --dir <dir>` /
  `bun --cwd <dir>`, same-manifest `pnpm run "/^test:.*/"` regex patterns, and same-manifest
  `npm-run-all` / `run-s` / `run-p` are expanded statically into one package-manager command per
  matching suite (plus Turbo `//#<task>` root tasks), up to 32 commands (more than 32 refuses with
  the exact count). Workspace members not selected by a filtered root `test` script are named under
  `notRun` instead of added as extra commands; Temrax follows the project's own selection rather
  than comparing test file counts against unselected members. When a `turbo.json` test task declares
  `dependsOn` (such as `^build`), or a root script chains a workspace build task in front of a
  workspace test task (`turbo run build && turbo run test`, `pnpm -r build && pnpm -r test`),
  `notRun` names the build command to run before `temrax deliver`. Only plain package names and folder filters are accepted; dynamic
  filters (`--affected`, `--since`, `...` dependency graphs) refuse by name.
- **`&&` chains, preparation steps, hooks, and hops:** unquoted `&&` chains and same-manifest script
  hops (`node --run`, `npm/pnpm/yarn/bun run`, including up to two hops through `pnpm`/`yarn`
  environment wrappers such as `cross-env TEST_SCOPE=node pnpm test:unit`) emit one command per link
  when every link resolves to a known runner (including `vp test [run]`). Non-runner preparation or build steps in front of a
  single trailing Jest, Vitest, Bun, Mocha, or flag-only `node --test` runner run as preparation
  inside the script; a test runner followed by another command refuses by name. A link, regex match,
  or `pre*`/`post*` lifecycle hook is skipped only when its own command text proves it makes nothing
  and tests nothing (such as `eslint`, `prettier --check`, `cspell`, or `tsc --noEmit`), and every
  skipped check is named together in one `notRun` line; build or generation links (`tsc` without
  `--noEmit`, `webpack`, `rollup`, `vite build`, `prisma generate`, `dist`) are never skipped. A
  project's own test launcher refuses directly without offering an unrelated Jest command.
- **Secondary `test:*` scripts, side runners, and Vitest browser projects:** every test-like
  script (matching `test`, `spec`, `e2e`, `integration`, `cypress`, `playwright` or mentioning a
  runner anywhere in its text) is either run by a command covering the same files or named under
  `notRun`—never skipped silently. Interactive, watch, or debugger scripts (`--watch`, `--ui`,
  `--headed`, `--debug`, `--inspect`, `--inspect-brk`, `mocha inspect`, `cypress open`), `:local`
  variants, check/build scripts (`test-dts`, `test:lint`), separate Vitest scripts selecting
  browser/E2E projects or chaining a build (`test-e2e`), unhandled secondary test scripts, and
  declared runners that no planned script starts are named under `notRun` rather than emitted as
  commands or blocking a working main suite. Standalone config files without a script or
  dependency (such as an unreferenced `vitest.e2e.config.ts`) and unconventional script names
  outside the test-like list remain outside automatic discovery. Where a Vitest configuration
  defines all inline projects statically with a separate browser project, `temrax init` selects the
  unit project script (`test-unit` / `test:unit`, when it covers every unit project) or unit
  `--project` flags and names every omitted project under `notRun`; `test:coverage` replaces the
  base command when the runner config sets coverage thresholds; uncovered runnable suites
  (`test:integration`, `test:e2e`, or sibling `test:*` scripts in packages without a root `test`
  script) are emitted as additional commands.
- **Competing lockfiles:** when multiple lockfiles exist, Temrax uses the manager declared in
  `packageManager` (or `pnpm-workspace.yaml` + `pnpm-lock.yaml`, otherwise `package-lock.json`),
  switches to test commands (`keepAdapter: false`), and names ignored lockfiles under `notRun`.
  Workspace monorepos and Vitest projects likewise use test commands rather than the single-package
  Node adapter.

## Excluded setups (refused at `temrax init`)

`temrax init` refuses unsupported setups early with a copyable `--test-command` example:

- **Contradicting flags** in a test script (`--watch`, `--watchAll`, `--ui`, `-u`, `-b`/`--bail`,
  `--outputFile`, `--reporter`, `--test-reporter`, `--update-snapshots=all`).
- **Unhandled orchestrators:** `nx` and `yarn workspace` / `yarn workspaces` (pass
  `--test-command` and `--test-reports`).
- **Yarn Berry Plug'n'Play (`pnp`)** and **`nodeLinker: pnpm`**. Set `nodeLinker: node-modules` in
  `.yarnrc.yml`.
- **`bunfig.toml` with `[test.reporter] junit = "..."`**, which overrides `--reporter-outfile`.
- **Other runners and syntax:** AVA, Karma, Jasmine, Tap, Cypress, WebdriverIO, uvu, Tape,
  QUnit, `@web/test-runner`, Nightwatch, TestCafe, CodeceptJS, Cucumber, `@hapi/lab`, Deno,
  `||`/`;`/`|` shell operators, more than 32 commands, and nested non-workspace `package.json`
  projects when they hold more test files than the configured main project.

## Discovery limits

- Folders holding dependencies, examples, or test data (`node_modules/`, `vendor/`, `third_party/`,
  `fixtures/`, `examples/`, `samples/`, `docs/`, `testdata/`), `.github/` helper packages without
  test files, bare `package.json` markers without `name`, `scripts`, dependencies or runner config
  (such as `{"type": "module"}`), and nested folders without test files, test scripts or runner
  configs are skipped. `.github/` helper packages that contain test files are named under `notRun`.
- Separate nested JavaScript projects outside declared workspaces do not block the main project
  when the configured part holds at least as many test files; they are listed under `notRun` with
  their folder, file, reason, and `--test-command ... --test-folder <dir>` line. When the root
  `package.json` has no tests of its own, a runnable nested project is configured in its folder
  (`cwd`).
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
