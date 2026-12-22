// The preset for Elixir projects built with Mix (`docs/technologies/elixir.md`).
// ExUnit ships no built-in JUnit XML or JSON formatter without an extra Hex package, so projects
// with tests receive an honest refusal with the ready command line to copy after adding one.
import type { PresetAnswer, PresetProject } from './types.ts';

export const title = 'Elixir';
export const markers: readonly string[] = ['mix.exs'];

const elixirTestFile = /(?:^|\/)test\/.*_test\.exs$/u;

const EXUNIT_REFUSAL =
  'ExUnit (`mix test`) writes no machine-readable test report without an extra Hex package. ' +
  'Add `{:junit_formatter, "~> 3.4", only: [:test]}` in mix.exs, register `JUnitFormatter` in test/test_helper.exs, and run ' +
  "`temrax init --test-command 'mix test' --test-reports '_build/test/**/test-junit-report.xml' --test-environment MIX_HOME --test-environment HEX_HOME`. " +
  'For a folder below the repository root add --test-folder with its name.';

export function commands({ paths }: PresetProject): PresetAnswer {
  if (!paths.some((path) => elixirTestFile.test(path))) return { commands: [], environment: [] };
  return EXUNIT_REFUSAL;
}
