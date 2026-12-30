# Elixir

**You need:** [Temrax prerequisites](../delivery/needs.md#what-it-needs) (Node.js 24.12+ or 26.x, Git 2.38+ / 2.41 on Windows, signed-in `gh` on GitHub) plus Elixir and Mix (`mix`) on `PATH` outside the checkout with `junit_formatter` added to `mix.exs` and fetched.

Run `npx temrax init` on your default branch, commit and land the setup files, then deliver pull requests from their branch with `npx temrax deliver` (use `npx.cmd` if PowerShell blocks `npx`; see [When setup or delivery stops](../delivery/when-it-stops.md)).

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

3. Run `mix deps.get` and `mix test` in the project. Commit `mix.exs`, `mix.lock` and
   `test/test_helper.exs`. Run `mix deps.get` again in each new worktree before verification.
   Git carries the lockfile across worktrees and leaves the ignored `deps/` behind.

4. Run `temrax init` with the command and report pattern:

   ```sh
   temrax init --test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME
   ```

   For an Elixir project inside a subdirectory, add `--test-folder <folder>`. In a Mix umbrella
   repository, `temrax init` lists each tested child app (`apps/<app>`) under `notRun`; run the
   command above at the umbrella root and check that each tested app writes a matching report.

## What counts

- Every JUnit XML file matching `_build/test/**/test-junit-report.xml` is parsed by Temrax's
  `junit-xml` reader.
- A failed test or compile error is red. Zero executed tests or a missing report is blocked, never
  green.
- Elixir packages (`mix.exs`) without `test/**/*_test.exs` files return no command so they do not
  block mixed repositories. Folders under `deps/`, `vendor/`, `third_party/`, `testdata/`,
  `fixtures/`, `examples/`, `samples/`, `docs/`, `templates/`, `.github/`, and `node_modules/` are
  skipped during discovery.

To reach **Verified**, assert each result first and report the measured value (never the expected
text itself) at the end of the test via `TEMRAX_PROOF`:
`if p = System.get_env("TEMRAX_PROOF"), do: File.write!(p, "balance-after=#{x}\n", [:append, :utf8])`.
See [Criteria and Verified](../delivery/criteria.md) for how **Verified** works and all
[reporting rules](../delivery/criteria.md#reporting-values-from-tests).

## Environment and limits

- Pass `MIX_HOME` and `HEX_HOME` through `--test-environment` so Mix and Hex keep caches outside the
  checkout.
- Ignore `_build/` and `deps/` in `.gitignore` so compilation artifacts do not trigger
  `dirty_tree` (uncommitted or unignored files in the checkout).
- On Windows, `mix.bat` accepts `mix test` without command-interpreter quoting issues.
