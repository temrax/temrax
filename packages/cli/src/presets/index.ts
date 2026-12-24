// The technologies `temrax init` recognizes beside a plain Node or a plain Python project: one
// import and one entry each.
import { posix } from 'node:path';
import * as cpp from './cpp.ts';
import * as dart from './dart.ts';
import * as dotnet from './dotnet.ts';
import * as elixir from './elixir.ts';
import * as go from './go.ts';
import * as java from './java.ts';
import * as javascript from './javascript.ts';
import * as php from './php.ts';
import * as python from './python.ts';
import * as ruby from './ruby.ts';
import * as rust from './rust.ts';
import * as scala from './scala.ts';
import * as swift from './swift.ts';
import type { NotRun, Preset } from './types.ts';

// Folders that hold copies, samples or test data. A marker there is no project of the repository.
const passedOver =
  /(?:^|\/)(?:\.github|node_modules|vendor|_vendored|deps|third_party|tests?|__tests__|testdata|fixtures|examples?|samples?|docs)\//u;

const BAZEL_FILE = /(?:^|\/)BUILD(?:\.bazel)?$/u;
const BAZEL_TEST = /^[ \t]*\w*test\s*\(/mu;
const BAZEL_ADVICE =
  'Bazel keeps its reports behind the link bazel-testlogs, outside the checkout. Commit a script such as test.sh that runs bazel test, copies each test.xml from there into the folder it is given, with its path, stops the server with bazel shutdown and ends with the exit code of bazel test. Then run `temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"`.';

const bazel: Preset = {
  title: 'Bazel',
  markers: ['MODULE.bazel', 'WORKSPACE', 'WORKSPACE.bazel'],
  commands: ({ paths, read }) => {
    const file = paths.find(
      (path) =>
        !passedOver.test(path) && BAZEL_FILE.test(path) && BAZEL_TEST.test(read(path) ?? ''),
    );
    if (file === undefined) return { commands: [], environment: [] };
    return `Found Bazel tests in ${file}. ${BAZEL_ADVICE}`;
  },
};

export const presets: readonly Preset[] = [
  java,
  dotnet,
  go,
  rust,
  cpp,
  bazel,
  javascript,
  python,
  php,
  ruby,
  elixir,
  scala,
  swift,
  dart,
];

const unconfiguredSuiteIgnored =
  /(?:^|\/)(?:node_modules|vendor|_vendored|third_party|testdata|fixtures|samples?|docs)\//u;

function unconfiguredSuitePreset(title: string, pattern: RegExp, reason: string): Preset {
  return {
    title,
    markers: [],
    commands: ({ paths }) => {
      const seen = new Set<string>();
      const notRun: NotRun[] = [];
      for (const path of paths) {
        if (unconfiguredSuiteIgnored.test(path) || !pattern.test(path)) continue;
        const folder = posix.dirname(path);
        if (seen.has(folder)) continue;
        seen.add(folder);
        notRun.push({ folder, file: path, reason });
      }
      return { commands: [], environment: [], ...(notRun.length > 0 ? { notRun } : {}) };
    },
  };
}

const BATS_NOT_RUN_PRESET = unconfiguredSuitePreset(
  'Bats',
  /\.bats$/u,
  'has Bats shell tests (Temrax has no preset for Bats yet)',
);

const REGO_NOT_RUN_PRESET = unconfiguredSuitePreset(
  'OPA Rego',
  /_test\.rego$/u,
  'has OPA Rego tests (Temrax has no preset for OPA Rego yet)',
);

const PESTER_NOT_RUN_PRESET = unconfiguredSuitePreset(
  'Pester',
  /\.tests\.ps1$/iu,
  'has Pester PowerShell tests (Temrax has no preset for Pester yet)',
);
export interface FoundProject {
  readonly preset: Preset;
  /** The project folder, `.` for the repository root. */
  readonly folder: string;
}

const inTests = /^tests?\/[^/]*$/u;
export interface TestsNotRun extends NotRun {
  readonly technology: string;
}

/** The same projects. Each notes in `notRun` what its answer leaves out, by its place in the repository. */
export function notingNotRun(projects: readonly FoundProject[], notRun: TestsNotRun[]) {
  return projects.map(({ preset, folder }): FoundProject => {
    const commands: Preset['commands'] = (project) => {
      const answer = preset.commands(project);
      if (typeof answer !== 'string') {
        for (const { folder: module, file, reason } of answer.notRun ?? [])
          notRun.push({
            technology: preset.title,
            folder: posix.join(folder, module),
            file: posix.join(folder, file),
            reason,
          });
        if (folder !== '.' && answer.commands.some((command) => command.cwd !== undefined)) {
          return {
            ...answer,
            commands: answer.commands.map((command) =>
              command.cwd === undefined
                ? command
                : { ...command, cwd: posix.join(folder, command.cwd) },
            ),
          };
        }
      }
      return answer;
    };
    return { folder, preset: { ...preset, commands } };
  });
}

/** The outermost folders with a marker of each technology among the tracked `paths`. */
export function findProjects(paths: readonly string[]): readonly FoundProject[] {
  const own = paths.filter((path) => !passedOver.test(path));
  const found: FoundProject[] = presets.flatMap((preset) => {
    const markers = preset.markers.map(
      (marker) =>
        new RegExp(
          `^${marker
            .split('*')
            .map((part) => part.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&'))
            .join('.*')}$`,
          'u',
        ),
    );
    const matches = (path: string) => markers.some((marker) => marker.test(posix.basename(path)));
    let files = own.filter(matches);
    if (files.length === 0 && preset.onlyInTests) {
      const all = paths.filter(matches);
      if (all.every((path) => inTests.test(path))) files = all;
    }
    if (preset === dotnet) {
      // Only an independently detected SDK project can bring in sibling test
      // folders. A fixture inside another stack's tests is not such a marker.
      if (!files.some(dotnet.projectPath)) return [];
      files = paths.filter((path) => dotnet.projectPath(path) && matches(path));
    }
    const folders = new Set(files.map((path) => posix.dirname(path)));
    return [...folders]
      .filter((folder) => {
        const parts = folder.split('/');
        return (
          folder === '.' ||
          (!folders.has('.') &&
            !parts.some((_, end) => end > 0 && folders.has(parts.slice(0, end).join('/'))))
        );
      })
      .sort()
      .map((folder) => ({ preset, folder }));
  });
  if (paths.some((path) => !unconfiguredSuiteIgnored.test(path) && /\.bats$/u.test(path))) {
    found.push({ folder: '.', preset: BATS_NOT_RUN_PRESET });
  }
  if (paths.some((path) => !unconfiguredSuiteIgnored.test(path) && /_test\.rego$/u.test(path))) {
    found.push({ folder: '.', preset: REGO_NOT_RUN_PRESET });
  }
  if (paths.some((path) => !unconfiguredSuiteIgnored.test(path) && /\.tests\.ps1$/iu.test(path))) {
    found.push({ folder: '.', preset: PESTER_NOT_RUN_PRESET });
  }
  return found;
}
