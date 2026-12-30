// The preset for Elixir projects built with Mix (`docs/technologies/elixir.md`).
// ExUnit ships no built-in JUnit XML or JSON formatter without an extra Hex package. Tested
// packages are named in `notRun` with the `junit_formatter` setup line so mixed repositories stay
// configurable while standalone repositories stop with it.
import { shellWord } from '../shell-word.ts';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

export const title = 'Elixir';
export const markers: readonly string[] = ['mix.exs'];

const mixFile = /^(?:(.*)\/)?mix\.exs$/u;
const elixirTest = /(?:^|\/)test\/.*_test\.exs$/u;

export function commands({ paths }: PresetProject): PresetAnswer {
  const folders = paths
    .map((path) => mixFile.exec(path))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => match[1] ?? '.')
    .sort();
  if (folders.length === 0) return { commands: [], environment: [] };

  const tested = new Set<string>();
  for (const path of paths) {
    const owner = folders
      .filter((folder) => folder === '.' || path.startsWith(`${folder}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!owner) continue;
    const local = owner === '.' ? path : path.slice(owner.length + 1);
    if (elixirTest.test(local)) tested.add(owner);
  }

  const notRun: NotRun[] = folders
    .filter((folder) => tested.has(folder))
    .map((folder) => {
      const word = shellWord(folder);
      const folderFlag = folder === '.' ? '' : ` --test-folder ${word}`;
      const subfolderHint =
        folder === '.' ? ' For a subfolder add --test-folder with its name.' : '';
      return {
        folder,
        file: folder === '.' ? 'mix.exs' : `${folder}/mix.exs`,
        reason:
          'ExUnit (`mix test`) writes no machine-readable test report without an extra Hex package. ' +
          'Add `{:junit_formatter, "~> 3.4", only: [:test]}` in mix.exs and register `JUnitFormatter` in test/test_helper.exs (`ExUnit.configure(formatters: [JUnitFormatter, ExUnit.CLIFormatter])`). ' +
          'Run `mix deps.get` in each worktree, commit and push the setup with mix.lock, then run ' +
          (word === null
            ? `the test command for ${folder} with --test-folder and --test-reports.`
            : `\`temrax init${folderFlag} --test-command "mix test" --test-reports "_build/test/**/test-junit-report.xml" --test-environment MIX_HOME --test-environment HEX_HOME\`.${subfolderHint}`),
      };
    });

  return notRun.length > 0
    ? { commands: [], environment: [], notRun }
    : { commands: [], environment: [] };
}
