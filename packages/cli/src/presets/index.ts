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

export const presets: readonly Preset[] = [
  java,
  dotnet,
  go,
  rust,
  cpp,
  javascript,
  python,
  php,
  ruby,
  elixir,
  scala,
  swift,
  dart,
];

// Folders that hold copies, samples or test data. A marker there is no project of the repository.
const passedOver =
  /(?:^|\/)(?:\.github|node_modules|vendor|_vendored|third_party|tests?|__tests__|testdata|fixtures|examples?|samples?|docs)\//u;

const unconfiguredSuiteIgnored =
  /(?:^|\/)(?:node_modules|vendor|_vendored|third_party|testdata|fixtures|samples?|docs)\//u;

function unconfiguredSuitePreset(
  title: string,
  matches: (path: string, paths: readonly string[]) => boolean,
  reason: string,
): Preset {
  return {
    title,
    markers: [],
    commands: ({ paths }) => {
      const seen = new Set<string>();
      const notRun: NotRun[] = [];
      for (const path of paths) {
        if (unconfiguredSuiteIgnored.test(path) || !matches(path, paths)) continue;
        const folder = posix.dirname(path);
        if (seen.has(folder)) continue;
        seen.add(folder);
        notRun.push({ folder, file: path, reason });
      }
      return { commands: [], environment: [], ...(notRun.length > 0 ? { notRun } : {}) };
    },
  };
}

const isBatsSpec = (path: string) => /\.bats$/u.test(path);
const isRegoSpec = (path: string) => /_test\.rego$/u.test(path);
const isPesterSpec = (path: string) => /\.tests\.ps1$/iu.test(path);
const isShellSpec = (path: string) => /_spec\.sh$/u.test(path);
const hasLuaProject = (paths: readonly string[]) =>
  paths.some(
    (path) =>
      !unconfiguredSuiteIgnored.test(path) &&
      (/\.lua$/u.test(path) || /(?:^|\/)\.(?:busted|specl)$/u.test(path)),
  );
const isLuaSpec = (path: string, paths: readonly string[]) =>
  /_spec\.lua$/u.test(path) || (/_spec\.yaml$/u.test(path) && hasLuaProject(paths));

const UNCONFIGURED_SUITES: readonly {
  readonly matches: (path: string, paths: readonly string[]) => boolean;
  readonly preset: Preset;
}[] = [
  {
    matches: isBatsSpec,
    preset: unconfiguredSuitePreset(
      'Bats',
      isBatsSpec,
      'has Bats shell tests (Temrax has no preset for Bats yet)',
    ),
  },
  {
    matches: isRegoSpec,
    preset: unconfiguredSuitePreset(
      'OPA Rego',
      isRegoSpec,
      'has OPA Rego tests (Temrax has no preset for OPA Rego yet)',
    ),
  },
  {
    matches: isPesterSpec,
    preset: unconfiguredSuitePreset(
      'Pester',
      isPesterSpec,
      'has Pester PowerShell tests (Temrax has no preset for Pester yet)',
    ),
  },
  {
    matches: isLuaSpec,
    preset: unconfiguredSuitePreset(
      'Lua',
      isLuaSpec,
      'has Lua tests (busted/specl; Temrax has no preset for Lua yet)',
    ),
  },
  {
    matches: isShellSpec,
    preset: unconfiguredSuitePreset(
      'ShellSpec',
      isShellSpec,
      'has ShellSpec shell tests (Temrax has no preset for ShellSpec yet)',
    ),
  },
];

export interface FoundProject {
  readonly preset: Preset;
  /** The project folder, `.` for the repository root. */
  readonly folder: string;
}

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
  for (const { matches, preset } of UNCONFIGURED_SUITES) {
    if (paths.some((path) => !unconfiguredSuiteIgnored.test(path) && matches(path, paths))) {
      found.push({ folder: '.', preset });
    }
  }
  return found;
}
