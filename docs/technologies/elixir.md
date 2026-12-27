# Elixir

Elixir's built-in test runner (`mix test` / `ExUnit`) ships only `ExUnit.CLIFormatter`, which
prints human-readable text to the terminal. Because `ExUnit` writes no built-in JUnit XML or JSON
report without an external Hex package, `temrax init` lists each tested Elixir package under
`notRun` with the `junit_formatter` command line to copy. Standalone Elixir repositories stop with
that reason; mixed repositories still configure their other technologies and keep Elixir visible in
`notRun`.

## Setup

1. Add `junit_formatter` as a test-only dependency in `mix.exs`:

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
- Ignore `_build/` and `deps/` in `.gitignore` so compilation artifacts do not trigger `dirty_tree`.
- On Windows, `mix.bat` accepts `mix test` without command-interpreter quoting issues.
