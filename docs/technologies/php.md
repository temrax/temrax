# PHP (PHPUnit, Pest and Composer)

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus PHP (matching your project's PHPUnit or Pest requirement) on `PATH` outside the checkout with Composer dependencies installed (`vendor/`).

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

## Setup

Install dependencies in each worktree with `composer install`. For applications that autoload their
own classes, keep the Composer vendor folder in that checkout. A linked package that the project
itself tracks must also resolve to this checkout. If Composer copied a local path package and its
PHP files changed, run `composer reinstall vendor/package` with the package name to refresh the copy.

Temrax runs PHP projects managed with Composer that test with PHPUnit or Pest. Both write standard
JUnit XML with `--log-junit`, so no extra packages or report plugins are required.

`npx temrax init` recognizes `composer.json` and writes one test command per Composer project folder
that has PHPUnit or Pest tests (`{reports}` is a fresh temporary folder Temrax creates outside your
checkout for each run):

- **PHPUnit:** `php vendor/bin/phpunit --do-not-cache-result --configuration <file> --log-junit {reports}/phpunit.xml`
- **Pest:** `php vendor/bin/pest --do-not-cache-result --configuration <file> --log-junit {reports}/pest.xml`
- **Symfony PHPUnit Bridge without PHPUnit itself:** `php vendor/bin/simple-phpunit …` with the same options,
  or `php phpunit …` or `php bin/phpunit …` when Git tracks such a launcher of the bridge (the preset
  also forwards `COMPOSER_HOME` and `SYMFONY_PHPUNIT_VERSION`)

Details of what `temrax init` writes:

- **Tracked configuration file:** When Git tracks `phpunit.xml`, `phpunit.dist.xml`, or
  `phpunit.xml.dist`, `temrax init` passes `--configuration <file>` explicitly (using PHPUnit's own
  precedence order when more than one is tracked). This prevents an untracked local `phpunit.xml`
  from overriding the shared `.dist` file and silently dropping test suites.
- **Without a PHPUnit config file:** When none of `phpunit.xml`, `phpunit.dist.xml`, or
  `phpunit.xml.dist` is tracked, `temrax init` appends the discovered `tests` or `test` folder
  because bare PHPUnit prints help and exits 1 without a config or target path. If a runner is
  declared and PHP test files exist outside `tests/` or `test/` with no tracked config file, fresh
  `temrax init` refuses even when `tests/` also exists, instead of silently skipping them. On repeat
  setup of an already configured project, existing saved commands stay untouched and `temrax init`
  warns naming any newly uncovered PHP test outside the selected folder.
- **Custom `bin-dir`:** If `composer.json` sets `config.bin-dir` (for example `"bin"`), `temrax init`
  uses `<bin-dir>/phpunit` or `<bin-dir>/pest`.
- **Pest projects:** Pest builds on PHPUnit and accepts the same `--do-not-cache-result`,
  `--configuration`, and `--log-junit` flags, but PHPUnit refuses to run Pest test files directly.
  When `pestphp/pest` is declared in `composer.json` or `composer.lock`, `temrax init` selects
  `<bin-dir>/pest`.
- **PHPUnit that nothing installs:** `temrax init` stops when a PHPUnit configuration is tracked, but
  `composer.json` and `composer.lock` name neither PHPUnit nor a package that brings it. It also stops
  when a tracked `phpunit` or `bin/phpunit` is a launcher of your own. Name the command yourself then.
- **Multiple Composer folders and mixed repositories:** Sibling folders with their own
  `composer.json` each receive a test command. A `composer.json` folder with no supported test
  runner or no tests does not block other projects in the repository; if it is the only project in
  the repository, `temrax init` stops and explains how to pass `--test-command` and `--test-reports`.

## Before delivery

- Install locked dependencies before running `temrax deliver` (`composer install`).
- The Symfony bridge installs a PHPUnit of its own at its first start and needs the network for that.
  Run `php vendor/bin/simple-phpunit install` (or your launcher with `install`) before, and again after
  an update of the bridge.
- Keep `vendor/` in `.gitignore` in normal projects. If a repository commits `vendor/`, Temrax
  ignores files inside `vendor/` during setup and runs the committed `vendor/bin/phpunit` or
  `vendor/bin/pest` (just as it handles a committed `node_modules/`).
- Make sure `php` is installed and on `PATH`. Calling `php` directly uses a native executable on
  Linux, macOS, and Windows and avoids Windows `.bat` wrapper restrictions (`composer.bat`).

## What counts

- Assertion failures (exit 1), runtime exceptions (exit 2), and PHP parse errors in test or source
  files mark the run red (failed).
- An empty test suite (0 tests) or a suite where every test is skipped or incomplete produces no
  passed case and blocks the run with `no_results` (exited 0 with zero passing tests), never green.
- Data provider cases (`#[DataProvider]`) are counted individually.
- CLI `--log-junit {reports}/phpunit.xml` overrides any `<logging><junit outputFile="..."/>`
  configured inside `phpunit.xml(.dist)` so no stray report is written into the checkout.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`:
`if ($p = getenv('TEMRAX_PROOF')) { file_put_contents($p, "balance-after={$x}\n", FILE_APPEND | LOCK_EX); }`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).

## Caches and limits

- **Result cache:** `--do-not-cache-result` prevents PHPUnit and Pest from writing
  `.phpunit.result.cache` into the checkout. If `phpunit.xml(.dist)` sets `cacheDirectory` (for
  example `.phpunit.cache`), an empty directory alone does not trigger `dirty_tree`, but once
  PHPUnit writes cache files inside it (for example during manual runs), add it to `.gitignore` so
  it does not trigger `dirty_tree`.
- **Risky and incomplete tests:** In PHPUnit's JUnit XML, `markTestIncomplete()` is emitted as
  `<skipped/>`, whereas a risky test (for example a test with zero assertions) is emitted as a
  plain `<testcase>` with exit 0 by default. To fail on risky or incomplete tests, set
  `failOnRisky="true"` and `failOnIncomplete="true"` in the tracked `phpunit.xml(.dist)` on `main`.
- **Non-Composer setups (PHAR or global `phpunit`):** Not auto-detected. Configure them directly
  with `--test-command` and `--test-reports`.
- **Configuration filters:** Filters inside `phpunit.xml(.dist)` (such as `defaultTestSuite`,
  `<exclude>`, or test groups) decide which tests PHPUnit runs; see
  [Known gaps](../delivery/gaps.md) for static filter limits.
