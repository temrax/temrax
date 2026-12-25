# PHP (PHPUnit, Pest and Composer)

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and PHP on `PATH` outside the checkout with Composer dependencies installed (`composer install`).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Temrax runs PHP projects managed with Composer that test with PHPUnit or Pest. Both write standard
JUnit XML with `--log-junit`, so no extra packages or report plugins are required.

`npx temrax init` recognizes `composer.json` and writes one test command per Composer project folder
that has PHPUnit or Pest tests (`{reports}` is a fresh temporary folder Temrax creates outside your
checkout for each run):

- **PHPUnit:** `php vendor/bin/phpunit --do-not-cache-result --configuration <file> --log-junit {reports}/phpunit.xml`
- **Pest:** `php vendor/bin/pest --do-not-cache-result --configuration <file> --log-junit {reports}/pest.xml`
- **Symfony PHPUnit Bridge without PHPUnit itself:** `php vendor/bin/simple-phpunit …` with the same options,
  or `php phpunit …` or `php bin/phpunit …` when Git tracks such a launcher of the bridge

Details of what `temrax init` writes:

- **Tracked configuration file:** When Git tracks `phpunit.xml`, `phpunit.dist.xml`, or
  `phpunit.xml.dist`, `temrax init` passes `--configuration <file>` explicitly (using PHPUnit's own
  precedence order when more than one is tracked). This prevents an untracked local `phpunit.xml`
  from overriding the shared `.dist` file and silently dropping test suites.
- **Without a PHPUnit config file:** When none of `phpunit.xml`, `phpunit.dist.xml`, or
  `phpunit.xml.dist` is tracked, `temrax init` appends the discovered `tests` or `test` folder
  because bare PHPUnit prints help and exits 1 without a config or target path. If a runner is
  declared and PHP test files exist outside `tests/` or `test/` with no tracked config file,
  `temrax init` refuses instead of silently skipping them.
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

## Caches and limits

- **Result cache:** `--do-not-cache-result` prevents PHPUnit and Pest from writing
  `.phpunit.result.cache` into the checkout. If `phpunit.xml(.dist)` sets `cacheDirectory` (for
  example `.phpunit.cache`), PHPUnit still creates the empty directory; add it to `.gitignore` so it
  does not trigger `dirty_tree` (uncommitted or unignored files) when you also run PHPUnit manually
  in the same checkout.
- **Risky and incomplete tests:** In PHPUnit's JUnit XML, `markTestIncomplete()` is emitted as
  `<skipped/>`, whereas a risky test (for example a test with zero assertions) is emitted as a
  plain `<testcase>` with exit 0 by default. To fail on risky or incomplete tests, set
  `failOnRisky="true"` and `failOnIncomplete="true"` in the tracked `phpunit.xml(.dist)` on `main`.
- **Non-Composer setups (PHAR or global `phpunit`):** Not auto-detected. Configure them directly
  with `--test-command` and `--test-reports`.
