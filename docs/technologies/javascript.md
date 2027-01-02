# JavaScript and TypeScript

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus `node`, `npx`, and your package manager on `PATH` outside the checkout with dependencies installed. Temrax rejects tools inside the checkout's (or its ancestors') `node_modules`, `_npx`, `node-gyp-bin`, or direct `lib/node_modules` `PATH` entries, while accepting independent installations (such as `pnpm/action-setup`) and standard Unix `<prefix>/bin` launchers that point into `<prefix>/lib/node_modules`; it never switches Node versions or installs packages itself.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## What Temrax configures

`npx temrax init` automatically configures Jest, Vitest, Mocha, Playwright, `bun test`, and
`node --test` projects using npm, pnpm, Yarn Classic, Yarn Berry (`nodeLinker: node-modules`), or
Bun — including workspace monorepos. Temrax itself requires Node.js 24.12+ (or 26.x), while your
project's test commands run with the package manager and Node on your `PATH`. Most setups write
explicit [project test commands](../design/test-commands.md) into `temrax.config.json`, where
`{reports}` is a fresh temporary folder Temrax creates outside your checkout for each run.
Single-package npm (`package-lock.json` v3) and pnpm (`pnpm-lock.yaml` v9, without
`pnpm-workspace.yaml` and not declaring pnpm 10 or newer in `packageManager` or
`devEngines.packageManager`) projects that use
`node --test` or a static Playwright config use Temrax's built-in whole-suite
[Node adapter](../../packages/stack-node/README.md) (projects declaring pnpm 10 or newer use
explicit commands so pnpm's version-management and dependency-verification flags can be passed).

## Changing the package manager

When the `packageManager` field and lockfile in a command's folder agree on npm, pnpm or Yarn
and the saved command uses another of these tools, `temrax verify check` and `temrax verify run`
print a notice on standard error. Both still use the configured commands.

On the default branch with the new package files, run `temrax init --json`. Compare the saved
`commands` with `detectedCommands` when setup recognises new invocations. Check the arguments
as well as the tool, especially workspace selectors and report destinations. Edit the affected
entries in `evidence.stack.commands` in `temrax.config.json`, preserving custom checks and other
settings. Run `temrax verify check` and compare the tests before committing the updated plan.

## Running project scripts through the package manager

When a `package.json` defines a test script, `temrax init` runs that script through the project's
package manager and appends only the report flags for its test runner. The package manager's shell
handles environment assignments (`TZ=UTC`, `cross-env`, `NODE_OPTIONS`), loaders (`dotenv -e`), and
each workspace member's working directory.

| Package manager                             | Root script invocation        | Workspace member invocation                     | Notes                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------- | ----------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **npm**                                     | `npm run <script> -- <flags>` | `npm --workspace=<dir> run <script> -- <flags>` | `--` is required so npm forwards runner flags; `--silent` is added only for stdout Playwright runs                                                                                                                                                                                                                                                                                              |
| **pnpm**                                    | `pnpm run <script> <flags>`   | `pnpm --filter ./<dir> run <script> <flags>`    | Uses `--dir <dir>` when `pnpm-workspace.yaml` is absent; passes `--use-stderr` for stdout Playwright runs; prepends `--config.manage-package-manager-versions=false` for pnpm 10+ and `--config.verify-deps-before-run=false` for pnpm 11+ (from `packageManager` or `devEngines.packageManager`), while `runCommand` also sets `pnpm_config_verify_deps_before_run=false` for every `pnpm` run |
| **Yarn Classic (v1)**                       | `yarn run <script> <flags>`   | `yarn workspace <pkg> run <script> <flags>`     | Member Playwright uses direct `npx --no-install playwright` (Yarn 1 workspace output prints a banner to `stdout`)                                                                                                                                                                                                                                                                               |
| **Yarn Berry (`nodeLinker: node-modules`)** | `yarn run <script> <flags>`   | `yarn workspace <pkg> run <script> <flags>`     | Always omits `--silent` (rejected by Yarn 4); `@yarnpkg/shell` also supports POSIX `VAR=val` on Windows                                                                                                                                                                                                                                                                                         |
| **Bun**                                     | `bun run <script> <flags>`    | `bun run <script> <flags>` (`cwd: <dir>`)       | Runs `bun test`, Jest, Vitest or Playwright scripts in the member's working directory (`bun --cwd` can exit 0 without writing a report); passes `--silent` only for stdout Playwright runs                                                                                                                                                                                                      |

For runners that write reports to files in `{reports}` (Jest, Vitest, Mocha, Bun, `node --test`),
`temrax init` omits `--silent` so package-manager errors (such as `ERR_PNPM_UNSUPPORTED_ENGINE`)
stay visible. For Playwright reports on `stdout`, pnpm uses `--use-stderr` to keep errors visible.
npm, Bun and Yarn Classic at the root use `--silent`. Yarn Berry omits `--silent`.
Projects set up earlier keep their commands.

With Yarn 4, start Temrax with `npx temrax`. Under Plug'n'Play, `yarn dlx` can prevent the
native helper from starting. Recent Yarn versions can also delay access to new releases
(`YN0016`).

**pnpm 10 and 11 offline note:** `--config.manage-package-manager-versions=false` stops standalone
pnpm 10 from downloading a different `packageManager` version offline; Temrax also sets
`pnpm_config_verify_deps_before_run=false` whenever it runs `pnpm` (in addition to prepending
`--config.verify-deps-before-run=false` when `packageManager` or `devEngines.packageManager`
declares pnpm 11+) so pnpm 11's default `verifyDepsBeforeRun: 'install'` does not abort
non-interactive runs. Because pnpm 11 replaced
`manage-package-manager-versions` with `pmOnFail`, offline hosts running pnpm 11 against a
different `packageManager` version still need matching pnpm installed or
`pnpm_config_pm_on_fail=ignore`.

**Security note:** Temrax runs the test script defined in the pull request's `package.json`, just
as Maven and Gradle run the pull request's build files. Because a pull request can edit its own
test script (unlike `temrax.config.json`, which Temrax always reads from the default branch),
Temrax still requires the command to exit `0` and write a readable test report with at least one
passing test.

**Windows shell limit:** on Windows, a script with a POSIX environment prefix such as `TZ=UTC` fails
in the shell of npm, pnpm, and Yarn Classic (the project's own shell limit); `temrax init` does not
refuse it because the same configuration runs on Linux.

**External prerequisites and environment notes:** projects whose test scripts load an untracked
`.env` file or expect a local database or services still set up cleanly and fail loudly until those
prerequisites exist; `temrax init` prints one-line notes when it detects `dotenv`, Compose/Prisma/Drizzle
files, tracked `.env*` files, environment variables set in CI workflows, test helper scripts, or
`CONTRIBUTING.md`, withheld runtime variables (`NODE_OPTIONS`, `LD_*`, `DYLD_*`), or Windows-incompatible
inline POSIX prefixes in npm/pnpm/Yarn 1 scripts (without ever reading `.env*` contents).

### Runner flags and fallbacks

- **Jest (`jest-json`):** appends `--ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/<name>.json`
  (omitting `--ci` when the script explicitly passes `--ci=false` or `--no-ci`, and overriding any
  `bail` setting in `jest.config.*` or `package.json#jest` so red runs keep every failed test name).
- **Vitest (`junit-xml`):** appends `--run` (when the script omits it), `--reporter=junit`, and
  `--outputFile={reports}/<name>.xml`.
- **Playwright (`junit-xml`, `stdout`):** appends `--reporter=junit --retries=0 --forbid-only --update-snapshots=none --output={reports}/<name>`
  and adds `PLAYWRIGHT_BROWSERS_PATH` to the `environment` list in `temrax.config.json` so Temrax
  forwards it automatically from your shell.
- **Bun (`junit-xml`):** appends `--reporter=junit --reporter-outfile={reports}/<name>.xml`.
- **Mocha (`junit-xml`):** appends `--reporter xunit --reporter-options output={reports}/<name>.xml`.
  Mocha loads `.mocharc.*` and `package.json#mocha` (including TypeScript loaders such as
  `node-option: ["import=tsx"]` or `--require ts-node/register`) and multiple spec folders,
  deduplicates `--grep`/`--fgrep` subset scripts behind an unfiltered suite, and
  unwraps `nyc` and `c8` coverage wrappers around known runners. Built-in terminal reporters
  (`spec`, `dot`, `tap`, ...) are overridden cleanly by `--reporter xunit`; custom or third-party
  reporters, `extends` / dynamic `require` / `import` / object spreads in `.mocharc.*`,
  `--reporter-options` / `reporter-option`, `--watch`, `--dry-run`,
  `--pass-on-failing-test-suite`, or a bare `--` separator refuse with a copyable Mocha example
  (and refusals for build/check steps or workspace members no longer print a misleading bare Mocha
  line).
- **`node --test` (`junit-xml`):** appends `--test-reporter=junit --test-reporter-destination={reports}/<name>.xml`
  for bare or flag-only scripts. Node needs those flags before paths, so Temrax runs unwrapped
  `node --test <paths>` directly. A wrapper can block setup or put an extra suite in `notRun`.
  If a build comes first, name [one script of your own](../delivery/when-it-stops.md#find-the-words-in-the-setup-message)
  that keeps every check. Land that setup on the default branch first.

## Config-only setups, workspaces, chains and task runners

Setups without a `scripts.test` entry write direct runner commands instead of wrapping a package
script:

- **Jest:** `npx --no-install jest --ci --no-cache --no-watchman --bail=0 --json --outputFile={reports}/jest.json`
  (adding `--projects <member>...` when only workspace members configure Jest). If both root and a
  member without its own script configure Jest, the root configuration must declare `projects`.
- **Vitest:** `npx --no-install vitest run ...` at root, `--root <member> --config <config>` per
  member, or `pnpm --filter ./<member> exec vitest run ...` in a pnpm workspace when
  `vitest` is declared in the member's dependencies. If both root and a member without its own
  script configure Vitest, the root configuration must declare `projects` or `workspace`.
- **Playwright:** `npx --no-install playwright test ...` at root, and in each workspace member with
  `cwd: <member>` and `--config=<config>` relative to that member.
- **Bun:** `bun test --reporter=junit --reporter-outfile={reports}/bun.xml` across all workspace
  packages from the project root.
- **Mocha:** `npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml`
  at root or in each workspace member's folder.

Workspaces (`pnpm-workspace.yaml` or `package.json#workspaces`, with `pnpm-workspace.yaml` taking
precedence) support:

- **Task runners, script hops, and regex patterns (never started):** `turbo [run]`, `lage [run]`,
  `vp run`, workspace-aligned `lerna run` (when `lerna.json` matches the workspace packages),
  `pnpm -r` / `--recursive` / `--filter`, `bun [run] --filter`, `npm [run] <task> --workspaces` /
  `--workspace`, `pnpm -w` / `--workspace-root`, `npm --prefix <dir>` / `pnpm --dir <dir>` /
  `bun --cwd <dir>`, same-manifest `pnpm run "/^test:.*/"` regex patterns, and same-manifest
  `npm-run-all` / `run-s` / `run-p` are expanded statically into one package-manager command per
  matching suite (plus Turbo `//#<task>` root tasks), up to 64 commands (more than 64 refuses with
  the exact count). Check `notRun` in the `temrax init` JSON for members a filtered root `test`
  script leaves out. It also lists builds declared by a Turbo dependency such as `^build` or a
  chain like `pnpm -r build && pnpm -r test`. Run those builds before `npx temrax deliver` and
  keep their output in `.gitignore`. If tests import a workspace package whose entry point Git
  ignores, check `notes` and see [Building workspace packages](#building-workspace-packages).
  Only plain package names and folder filters are accepted. Dynamic filters (`--affected`,
  `--since`, `...` dependency graphs) refuse by name.
- **`&&` chains, preparation steps, hooks, and hops:** unquoted `&&` chains and same-manifest script
  hops (`node --run`, `npm/pnpm/yarn/bun run`, including up to two hops through `pnpm`/`yarn`
  environment wrappers such as `cross-env TEST_SCOPE=node pnpm test:unit`) emit one command per link
  when every link resolves to a known runner (including Vite+ `vp test [run]`). Non-runner preparation or build steps in front of a
  single trailing Jest, Vitest, Bun, Mocha, or flag-only `node --test` runner run as preparation
  inside the script; a test runner followed by another command refuses by name. A link, regex match,
  or `pre*`/`post*` lifecycle hook is skipped only when its own command text proves it makes nothing
  and tests nothing (such as `eslint`, `prettier --check`, `cspell`, or `tsc --noEmit`), and every
  skipped check is named together in one `notRun` line; build or generation links (`tsc` without
  `--noEmit`, `webpack`, `rollup`, `vite build`, `prisma generate`, `dist`) are never skipped. A
  project's own test launcher (including local scripts under `scripts/`, `bin/`, or `tools/` that
  invoke a test runner) refuses directly without offering an unrelated Jest command.
- **Unbuilt compiled test targets:** Mocha, `node --test`, and Jest targets that point at untracked
  compiled output (`out/`, `lib/`, `dist/`, or `tsconfig.json` `outDir`) without a preceding build
  step in the script or its `pre<script>` hook — or whose TypeScript build step sets `noEmit` or
  `emitDeclarationOnly` — are refused at `temrax init` with the exact build fix rather than failing
  in a clean checkout.
- **Secondary `test:*` scripts, side runners, and Vitest browser projects:** every test-like
  script (matching `test`, `spec`, `e2e`, `integration`, `cypress`, `playwright` or mentioning a
  runner anywhere in its text) is either run by a command covering the same files or named under
  `notRun`—never skipped silently. Interactive, watch, or debugger scripts (`--watch`, `--ui`,
  `--headed`, `--debug`, `--inspect`, `--inspect-brk`, `mocha inspect`, `cypress open`), `:local`
  variants, check/build scripts (`test-dts`, `test:lint`), separate Vitest scripts selecting
  browser/E2E projects or chaining a build (`test-e2e`), Playwright browser suites beside unit
  tests, solo Playwright suites without a working local server (a `baseURL` or hardcoded
  `localhost` URL without a `webServer`, an unbuilt local server binary, or a Vite proxy to an
  external local backend), unhandled secondary test scripts, and
  declared runners that no planned script starts are named under `notRun` rather than emitted as
  commands or blocking a working main suite.
  When setup can build a command for a Playwright suite left out beside unit tests, it shows the
  JSON entry for `evidence.stack.commands` and names `PLAYWRIGHT_BROWSERS_PATH` for
  `evidence.stack.environment`. If your project uses the built-in `node` adapter, keep its
  settings and read [Project test commands](../design/test-commands.md) before switching to
  `"adapter": "command"`.
  Standalone config files without a script or
  dependency (such as an unreferenced `vitest.e2e.config.ts`) and unconventional script names
  outside the test-like list remain outside automatic discovery; filters inside a test runner's own
  configuration file can also leave tests out (see [Known gaps](../delivery/gaps.md)). Mode-gated Vitest browser configs
  that activate browser tests only under a specific `--mode` do not block plain unit scripts. Where
  a Vitest configuration
  defines all inline projects statically with a separate browser project, `temrax init` selects the
  unit project script (`test-unit` / `test:unit`, when it covers every unit project) or unit
  `--project` flags and names every omitted project under `notRun`; `test:coverage` replaces the
  base command when the runner config sets coverage thresholds; uncovered runnable suites
  (`test:integration`, `test:e2e`, or sibling `test:*` scripts in packages without a root `test`
  script) are emitted as additional commands. An unfiltered `node --test` script can cover a
  second one when each of its extra patterns matches tracked files and the first script already
  selects all of those files.
- **Multiple lockfiles:** When a repository contains more than one lockfile, Temrax picks the
  package manager declared in `packageManager` or `devEngines.packageManager` (otherwise `pnpm`
  when `pnpm-workspace.yaml` and `pnpm-lock.yaml` exist, else `npm`), writes explicit test commands
  to `temrax.config.json`, and lists the ignored lockfiles under `notRun`. Vitest and workspaces
  with separate member test commands also use explicit test commands.

## Building workspace packages

Suppose the cart tests import `@shop/api`, its entry points to `dist/index.js`, and Git ignores
`dist/`. A clean checkout lacks that file. If the API imports `@shop/tax`, build tax first,
then the API, then run the cart tests. Use the project's build that follows this dependency order.

- If Temrax runs your test script through a package manager, put the build at the start of that
  script. Stop on a failed build and pass the report arguments to the test runner.
- If Temrax runs the runner directly, use one entry in `evidence.stack.commands` to call a script
  that performs all three steps. Keep the runner's report format and path. Separate entries
  do not guarantee build order.

The built-in Node adapter reads a plain `node --test` script. Keep that script intact. To run a
build and tests together, use a separate script with the
[command adapter](../design/test-commands.md#configuration) and preserve your existing review rules.
The note itself changes no settings.

## Excluded setups (refused at `temrax init`)

`temrax init` refuses unsupported setups early with a copyable `--test-command` / `--test-reports`
example (see [Project test commands](../design/test-commands.md) for all flags, such as
`npx temrax init --test-command "npx --no-install vitest run --reporter=junit --outputFile={reports}/web.xml" --test-reports "{reports}/web.xml"`):

- **Contradicting flags** in a test script (`--watch`, `--watchAll`, `--ui`, `-u`, `-b`/`--bail`,
  `--outputFile`, `--reporter`, `--test-reporter`, `--update-snapshots=all`).
- **Unhandled orchestrators:** `nx`, `rush`, unaligned `lerna`, and `yarn workspace` /
  `yarn workspaces` (pass `--test-command` and `--test-reports`).
- **Yarn Berry Plug'n'Play (`pnp`)** and **`nodeLinker: pnpm`**. Set `nodeLinker: node-modules` in
  `.yarnrc.yml`.
- **`bunfig.toml` with `[test.reporter] junit = "..."`**, which overrides `--reporter-outfile`.
- **Other runners and syntax:** AVA, Karma, Jasmine, Tap, Cypress, WebdriverIO, uvu, Tape,
  QUnit, `@web/test-runner`, Nightwatch, TestCafe, CodeceptJS, Cucumber, `@hapi/lab`, Deno,
  `||`/`;`/`|` shell operators, more than 64 commands, and nested non-workspace `package.json`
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
- A whole JavaScript project folder with `package.json` and no runnable tests (alone or beside
  another covered language) is listed under `notCovered` in `temrax init`'s JSON output. Individual
  untested workspace members inside a covered JavaScript project are not listed under `notCovered`.

## Report reading (`jest-json`)

Jest writes its native JSON report with `--json --outputFile={reports}/jest.json`, so no extra
package such as `jest-junit` is required.

- Failed assertions, suite-level failures with empty `assertionResults` (TypeScript compile errors,
  syntax errors, top-level throws, worker `process.exit(0)`), failed snapshots (`--ci`), and
  top-level failure flags (`success: false`) always mark the run red.
- Zero executed tests (including `--passWithNoTests`) and suites with only `test.skip` or
  `test.todo` cases are blocked with `no_results` (exited 0 with zero passing tests), never green.
- Cases that passed only after `jest.retryTimes()` (`invocations > 1` or non-empty `retryReasons`)
  count as passed and are named as flaky.

## Reporting values for Verified

Assert each result first, then report the measured value (never the expected text itself) at the
end of the test under its `Criterion` name:

- **Vitest 3.2+** (take `{ annotate }` from the test context, `async ({ annotate }) =>`):
  `await annotate(String(x), 'balance-after');`
- **`node --test`** (`async (t) =>`): `await t.test('balance-after=' + x, () => {});`
- **Jest, Mocha, Bun, older or unknown Vitest, or Playwright (`playwright.config.*` project command,
  from Node test code):** add `import * as fs from 'node:fs';` (or `const fs = require('node:fs');`
  in CommonJS) at the top of the file and append
  `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, 'balance-after=' + x + '\n');`
  (Playwright with the simple built-in adapter cannot report values yet).

See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).

## Caches, daemons, environment and Windows

- **Caches and daemons:** `--no-cache` disables Jest's transform and Haste caches; `--no-watchman`
  prevents spawning a Watchman daemon; `--ci` prevents writing new snapshots into the checkout.
  `bun test` keeps no test-result cache and starts no background daemon.
- **Environment:** Jest, Vitest, `node --test` and Bun need no extra variables. When Playwright is
  included, `temrax init` adds `PLAYWRIGHT_BROWSERS_PATH` to the `environment` list in
  `temrax.config.json` so Temrax forwards it automatically from your shell. When a package or
  workspace declares Testcontainers, `temrax init` also adds `DOCKER_HOST` to `environment` (even
  when another workspace member has a skipped Playwright suite beside executed Node or Vitest
  tests).
- **Windows:** `temrax` resolves `npm`, `pnpm`, `yarn`, and `npx` to their `.cmd` launchers (never
  `.ps1`) and runs `bun.exe` directly. Script names, workspace package names, and appended arguments
  are checked against Windows `.cmd` unsafe characters.
- **Known limit:** Neither Jest nor `bun test` has a CLI flag equivalent to Playwright's
  `--forbid-only`. A committed `test.only` runs only the focused tests and can exit 0.
