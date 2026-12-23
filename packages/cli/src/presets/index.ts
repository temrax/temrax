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
  /(?:^|\/)(?:node_modules|vendor|third_party|tests?|__tests__|testdata|fixtures|examples?|samples?|docs)\//u;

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

/** The files among `paths` that mark a project of the technology. */
function markersOf(preset: Preset, paths: readonly string[]): readonly string[] {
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
  return paths.filter((path) => markers.some((marker) => marker.test(posix.basename(path))));
}

const foldersOf = (files: readonly string[]) => new Set(files.map((path) => posix.dirname(path)));

// A file in `test` or `tests`, or one folder below.
const nearTests = /^((?:[^/]+\/)*?)tests?\/([^/]+\/)?[^/]+$/u;

/**
 * The folders with a marker in `test` or `tests`, or one folder below, that `findProjects` passes
 * over. Such a folder can hold a test project or a fixture.
 */
export function projectsInTests(paths: readonly string[]): readonly FoundProject[] {
  const found = findProjects(paths);
  const files = paths.filter((path) => {
    const [, outer = '', inner = ''] = nearTests.exec(path) ?? [null, 'tests/'];
    return !passedOver.test(outer + inner);
  });
  return presets.flatMap((preset) =>
    [...foldersOf(markersOf(preset, files))]
      .filter((folder) => !found.some((own) => own.preset === preset && own.folder === folder))
      .sort()
      .map((folder) => ({ preset, folder })),
  );
}

/** The outermost folders with a marker of each technology among the tracked `paths`. */
export function findProjects(paths: readonly string[]): readonly FoundProject[] {
  const own = paths.filter((path) => !passedOver.test(path));
  return presets.flatMap((preset) => {
    let files = markersOf(preset, own);
    if (files.length === 0 && preset.onlyInTests) {
      const all = markersOf(preset, paths);
      if (all.every((path) => inTests.test(path))) files = all;
    }
    if (preset === dotnet) {
      // Only an independently detected SDK project can bring in sibling test
      // folders. A fixture inside another stack's tests is not such a marker.
      if (!files.some(dotnet.projectPath)) return [];
      files = markersOf(preset, paths.filter(dotnet.projectPath));
    }
    const folders = foldersOf(files);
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
}
