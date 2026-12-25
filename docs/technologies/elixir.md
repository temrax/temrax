# Elixir

**You need:** Node.js 24.12+ (or 26.x) with npm, Git 2.38+, GitHub CLI (`gh auth login`), a local clone of your GitHub repository, and Elixir and Mix on `PATH` with `junit_formatter` added to `mix.exs` and fetched (`mix deps.get`).
Temrax runs your tests before a pull request merges, with no local install required (`npx` runs it directly; use `npx.cmd` if PowerShell blocks `npx`).

1. **Set up once on your default branch:** run `npx temrax init` at the repository root. It writes `temrax.config.json` and coding-agent instructions (`AGENTS.md`, `CLAUDE.md`, `.claude/`, `.agents/`, plus `GEMINI.md` if Gemini CLI is present) — or stops, explains why, and prints `--test-command` and `--test-reports` options or a starting command when setup cannot pick one automatically (if you ran `npx temrax`, prefix any printed `temrax ...` command with `npx`). Review, commit, and land those setup files on your default branch (via a normal pull request if it is protected).
2. **Deliver each pull request from its branch:** push your changes on a feature branch, open one ready (non-draft) pull request to your default branch, and from a clean checkout of that branch run `npx temrax deliver` (or ask your coding agent; Temrax detects the pull request automatically with no flags).

Delivery runs your configured tests on the pull request commit and merges it (`merged`), adds it to your GitHub merge queue (`enqueued`), or stops as `verified` on a protected branch without a queue (printing a merge command for the checked pull request head when a merge method is enabled, or stopping for you to merge on GitHub) — never merging if a test fails or no test passes.
When setup or delivery stops, see [When setup or delivery stops](../delivery/when-it-stops.md).

## Setup

Elixir's built-in test runner (`mix test` / `ExUnit`) ships only `ExUnit.CLIFormatter`, which
prints human-readable text to the terminal. Because `ExUnit` writes no built-in JUnit XML or JSON
report without an external Hex package, `npx temrax init` lists each tested Elixir package under
`notRun` in its JSON output (tests setup left out) with the `junit_formatter` command line to copy. Standalone Elixir
repositories stop with that reason; mixed repositories still configure their other technologies and
keep Elixir visible in `notRun`.

1. Add `junit_formatter` as a test-only dependency in `mix.exs` and run `mix deps.get`:

   ```elixir
   defp deps do
     [
       {:junit_formatter, "~> 3.4", only: [:test]}
     ]
   end
   ```

2. Register `JUnitFormatter` in `test/test_helper.exs`:

   ```elixir
   ExUnit.configure(formatters: [JUnitFormatter, ExUnit.CLIFormatter])
   ExUnit.start()
   ```

   For umbrella projects, register `JUnitFormatter` in each app's `apps/<app>/test/test_helper.exs`
   so every app writes its report under `_build/test/lib/<app>/test-junit-report.xml`.

3. Commit `mix.exs`, `mix.lock`, and `test/test_helper.exs`, then run `temrax init` with the
   command and report pattern (the single quotes below are for POSIX shells — use double quotes in
   Windows `cmd.exe`):

   ```sh
   temrax init --test-command 'mix test' --test-reports '_build/test/**/test-junit-report.xml' --test-environment MIX_HOME --test-environment HEX_HOME
   ```

   For an Elixir project inside a subdirectory, add `--test-folder <folder>`.

## What counts

- Every JUnit XML file matching `_build/test/**/test-junit-report.xml` is parsed by Temrax's
  `junit-xml` reader.
- A failed test or compile error is red. Zero executed tests or a missing report is blocked, never
  green.
- Elixir folders without `*_test.exs` files return no command so they do not block mixed
  repositories.

## Environment and limits

- Pass `MIX_HOME` and `HEX_HOME` through `--test-environment` so Mix and Hex keep caches outside the
  checkout.
- Ignore `_build/` and `deps/` in `.gitignore` so compilation artifacts do not trigger
  `dirty_tree` (uncommitted or unignored files in the checkout).
- On Windows, `mix.bat` accepts `mix test` without command-interpreter quoting issues.
