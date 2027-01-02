// The technologies `temrax init` recognizes beside a plain Node or a plain Python project: one
// import and one entry each.
import { posix } from 'node:path';
import {
  accountForRepositoryTests,
  coverageContext,
  standaloneSuiteTitles,
  type ObservedPreset,
  type RefusedPreset,
} from './account.ts';
import { onlyCTestModule } from './cmake-folders.ts';
import * as cpp from './cpp.ts';
import * as dart from './dart.ts';
import * as dotnet from './dotnet.ts';
import * as elixir from './elixir.ts';
import * as go from './go.ts';
import * as java from './java.ts';
import * as javascript from './javascript.ts';
import { keysOfNote, onlyNames } from './javascript-project.ts';
import { extractRunScript, jsCommandCoversFile, jsCommandTargetDir } from './account-coverage.ts';
import * as php from './php.ts';
import * as python from './python.ts';
import * as ruby from './ruby.ts';
import * as rust from './rust.ts';
import * as scala from './scala.ts';
import {
  isDocumentationJsFolder,
  secondLanguageJsNoteForPythonAdapter,
} from './second-language-js.ts';
import * as swift from './swift.ts';
import { shellWord } from '../shell-word.ts';
import type { NotRun, Preset, PresetCommand } from './types.ts';

// Folders that hold copies, samples or test data. A marker there is no project of the repository.
const passedOver =
  /(?:^|\/)(?:\.github|node_modules|vendor|_vendored|deps|third_party|testdata|fixtures|examples?|samples?|docs|templates?)\//u;

// Existing projects can define test targets here, but these folders do not start new projects.
const testFolder = /(?:^|\/)(?:tests?|__tests__)\//u;
const BAZEL_FILE = /(?:^|\/)BUILD(?:\.bazel)?$/u;
const BAZEL_TEST = /^[ \t]*\w*test\s*\(/mu;
const BAZEL_ADVICE =
  'Bazel keeps its reports behind the link bazel-testlogs, outside the checkout. Commit a script such as test.sh that runs bazel test, copies each test.xml from there into the folder it is given, with its path, stops the server with bazel shutdown and ends with the exit code of bazel test. Then run `temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/**/*.xml"`.';

export function isBazelTest(path: string, read: (path: string) => string | null): boolean {
  return !passedOver.test(path) && BAZEL_FILE.test(path) && BAZEL_TEST.test(read(path) ?? '');
}

const bazel: Preset = {
  title: 'Bazel',
  markers: ['MODULE.bazel', 'WORKSPACE', 'WORKSPACE.bazel'],
  commands: ({ paths, read }) => {
    const file = paths.find((path) => isBazelTest(path, read));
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

export interface FoundProject {
  readonly preset: Preset;
  /** The project folder, `.` for the repository root. */
  readonly folder: string;
}

const inTests = /^tests?\/[^/]*$/u;
export interface TestsNotRun extends NotRun {
  readonly technology: string;
}

const originalNotice = new WeakMap<TestsNotRun, { note: NotRun; folder: string }>();

export function composerScriptsOf(entry: TestsNotRun) {
  const source = originalNotice.get(entry);
  return source && php.composerScripts.get(source.note);
}

export function remainingComposerScripts(
  entries: readonly TestsNotRun[],
  commands: readonly PresetCommand[],
): TestsNotRun[] {
  return entries.flatMap((entry) => {
    const names = composerScriptsOf(entry);
    if (!names) return [entry];
    const missing = names.filter(
      (name) =>
        !commands.some(
          ({ tool, args = [], cwd = '.' }) =>
            tool === 'composer' &&
            cwd === entry.folder &&
            (args[0] === name ||
              ((args[0] === 'run' || args[0] === 'run-script') && args[1] === name)),
        ),
    );
    if (!missing.length) return [];
    if (missing.length === names.length) return [entry];
    const note = php.scriptNotice(missing);
    const left = { ...entry, reason: note.reason };
    originalNotice.set(left, { note, folder: entry.folder });
    return [left];
  });
}

/** A saved plan can add its own commands. Reuse the preset's names, grouping and file checks. */
export function savedPlanOmissions(
  notes: readonly TestsNotRun[],
  inferred: ReadonlySet<TestsNotRun>,
  configured: readonly PresetCommand[],
  paths: readonly string[],
  read: (path: string) => string | null,
): TestsNotRun[] {
  if (!notes.length) return [];
  const ctx = coverageContext(paths, read);
  const pytest = configured.map((command) =>
    python.savedPytestSelection(command, ctx.pathSet, read),
  );
  const scripts = configured.map((command) => ({
    folder: jsCommandTargetDir(command, ctx),
    key: extractRunScript(command.tool, command.args ?? [])?.scriptKey,
  }));
  const left: TestsNotRun[] = [];
  for (const entry of notes) {
    const source = originalNotice.get(entry);
    if (composerScriptsOf(entry)) {
      left.push(...remainingComposerScripts([entry], configured));
    } else if (source && keysOfNote(source.note).length) {
      const runs = (key: string) =>
        scripts.some((script) => script.folder === entry.folder && script.key === key);
      for (const part of javascript.missingScripts(source.note, runs)) {
        left.push({
          ...entry,
          reason: inFolder(part.reason, source.folder),
        });
      }
    } else if (entry.technology === 'Python' && source && source.note.folder !== '.') {
      if (!pytest.some((selects) => selects?.(entry.folder))) left.push(entry);
    } else if (
      entry.technology === 'JavaScript' &&
      inferred.has(entry) &&
      !configured.some((command) => jsCommandCoversFile(command, entry.file, ctx, 'require-match'))
    ) {
      left.push(entry);
    }
  }
  return left;
}

interface FoundMetadata {
  readonly paths: readonly string[];
  readonly standaloneOnly: boolean;
}

const metadataByFound = new WeakMap<readonly FoundProject[], FoundMetadata>();

function luaAdvice(paths: readonly string[]): string {
  const specl = paths.find((path) => /_spec\.yaml$/u.test(path));
  if (specl !== undefined)
    return `Check which Lua test runner the project uses (found Specl specs such as ${specl}). Commit a wrapper script (such as test.sh) that runs specl and writes JUnit XML into "$1/junit.xml", then run \`temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/junit.xml"\`, or pass another runner with --test-command and --test-reports.`;
  const busted = paths.find((path) => /_spec\.lua$/u.test(path));
  const detail = busted === undefined ? '' : ` (found ${busted})`;
  return `Check which Lua test runner the project uses, such as busted with --output=junit${detail}. Commit a wrapper script (such as test.sh) that runs \`busted --output=junit > "$1/junit.xml"\`, then run \`temrax init --test-command "./test.sh {reports}" --test-reports "{reports}/junit.xml"\`, or pass another runner with --test-command and --test-reports.`;
}

function standaloneSuitePreset(title: string): Preset {
  return {
    title,
    markers: [],
    commands: ({ paths }) =>
      `Temrax has no preset for ${title} yet. ${title === 'Lua' ? luaAdvice(paths) : 'Name the test command with --test-command and --test-reports.'}`,
  };
}

interface PrintedOption {
  readonly name: string;
  readonly value: string;
}

/** The options of `temrax init` that follow each other in a sentence from `start` on, and their end. */
function printedOptions(text: string, start: number) {
  // The value is one word. A full stop behind a bare one belongs to the sentence.
  const option = /(--test-[a-z]+) ("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'`]*[^\s"'`.,;:)])/uy;
  const options: PrintedOption[] = [];
  let end = start;
  for (let at = start; ; at = end + 1) {
    option.lastIndex = at;
    const found = option.exec(text);
    if (!found) return { options, end };
    options.push({ name: found[1]!, value: found[2]! });
    end = option.lastIndex;
    if (text[end] !== ' ') return { options, end };
  }
}

/**
 * Somebody types a printed example in the root, and the project is in `folder` below it. A preset
 * knows its project only, so a folder that its example names already counts from there.
 */
export function inFolder(text: string, folder: string): string {
  if (folder === '.') return text;
  let said = '';
  let from = 0;
  for (let at = text.indexOf('--test-'); at >= 0; at = text.indexOf('--test-', at)) {
    const { options, end } = printedOptions(text, at);
    // Without a command in quotes the sentence speaks about the options.
    if (!options.some(({ name, value }) => name === '--test-command' && /^["']/u.test(value))) {
      at++;
      continue;
    }
    if (!options.some(({ name }) => name === '--test-folder')) {
      // Keep the folder with the last stdout report, before the shared environment.
      const last = options.findLastIndex(({ name }) => name !== '--test-environment');
      const report = options[last];
      const atFolder =
        report?.name === '--test-reports' && report.value === 'stdout' ? last + 1 : options.length;
      options.splice(atFolder, 0, { name: '--test-folder', value: '.' });
    }
    const typed: PrintedOption[] = [];
    for (const option of options) {
      if (option.name !== '--test-folder') {
        typed.push(option);
        continue;
      }
      const path = posix.join(folder, option.value.replace(/^(["'])(.*)\1$/u, '$2'));
      const value = shellWord(path);
      if (value === null)
        return `Name the test command and reports for ${path} and give its path with --test-folder.`;
      typed.push({ name: option.name, value });
    }
    said += text.slice(from, at) + typed.map(({ name, value }) => `${name} ${value}`).join(' ');
    from = end;
    at = end;
  }
  return said + text.slice(from);
}

/** A complete init command for one omitted suite would replace the planned checks.
 * Keep the preparation steps and option lists that explain how to combine suites. */
export function keepPlannedChecks(item: TestsNotRun): TestsNotRun {
  const { reason } = item;
  // These notices name every planned suite, or ask for it.
  if (
    /every suite in one setup|keep all other project commands|these tests with the configured suites/u.test(
      reason,
    )
  )
    return item;
  let from = 0;
  let kept = '';
  for (const match of reason.matchAll(/(?:\btemrax init )?(?=--test-[a-z]+ )/gu)) {
    if (match.index < from) continue;
    const { options, end } = printedOptions(reason, match.index + match[0].length);
    if (!options.some(({ name, value }) => name === '--test-command' && /^["']/u.test(value)))
      continue;
    const quoted = reason[match.index - 1] === '`' && reason[end] === '`';
    kept += reason.slice(from, quoted ? match.index - 1 : match.index);
    kept +=
      'one setup that includes these tests and every check already planned in temrax.config.json';
    const variables = options.filter(({ name }) => name === '--test-environment');
    if (variables.length)
      kept += ' (include ' + variables.map(({ value }) => value).join(', ') + ')';
    from = quoted ? end + 1 : end;
  }
  if (from === 0) return item;
  const updated = { ...item, reason: kept + reason.slice(from) };
  if (onlyNames.has(item)) onlyNames.add(updated);
  return updated;
}

/** A refusal that prints no example still has to say where the command runs. */
function refusalIn(folder: string, text: string): string {
  const named = inFolder(text, folder);
  if (folder === '.' || !named.includes('--test-command') || named.includes('--test-folder'))
    return named;
  return `${named} Add --test-folder with "${folder}", since the command runs there.`;
}

function normalizeCommandCwd(folder: string, command: PresetCommand): PresetCommand {
  if (folder === '.') return command;
  return {
    ...command,
    cwd: command.cwd === undefined ? folder : posix.join(folder, command.cwd),
  };
}

/**
 * The same projects. Each notes in `notRun` what its answer leaves out, by its place in the
 * repository, and after the last preset runs the unified end-of-presets repository test account.
 */
export function notingNotRun(
  projects: readonly FoundProject[],
  notRun: TestsNotRun[],
  inferred?: Set<TestsNotRun>,
) {
  const meta = metadataByFound.get(projects);
  const observed: ObservedPreset[] = [];
  const refusedPresets: RefusedPreset[] = [];
  const fallbackPaths = new Set<string>();
  let repoRead: ((path: string) => string | null) | null = null;

  return projects.map(({ preset, folder }, index): FoundProject => {
    const commands: Preset['commands'] = (project) => {
      if (repoRead === null) {
        repoRead =
          folder === '.'
            ? project.read
            : (repoPath: string) => project.read(posix.relative(folder, repoPath));
      }
      if (meta === undefined) {
        for (const path of project.paths) fallbackPaths.add(posix.join(folder, path));
      }
      const around = folder === '.' || meta === undefined ? null : { folder, paths: meta.paths };
      const given = preset.commands(
        around ? { ...project, repository: { ...around, read: repoRead } } : project,
      );
      // A Python example already names its lockfile's folder from the repository root.
      const origin = (text: string) =>
        preset === python && text.includes('--test-folder ') ? '.' : folder;
      const rawAnswer = typeof given === 'string' ? refusalIn(origin(given), given) : given;
      let answer = rawAnswer;
      if (
        preset === javascript &&
        typeof answer !== 'string' &&
        answer.commands.length === 0 &&
        (answer.notRun?.length ?? 0) === 0 &&
        (answer.withoutTests?.length ?? 0) > 0 &&
        projects.some((other) => other.preset !== javascript) &&
        isDocumentationJsFolder(folder, project.read('package.json'))
      ) {
        const { withoutTests: _dropped, ...rest } = answer;
        answer = rest;
      }
      if (
        preset === python &&
        folder === '.' &&
        typeof answer !== 'string' &&
        answer.keepAdapter !== false &&
        (answer.withoutTests?.length ?? 0) === 0 &&
        answer.testFiles !== 0 &&
        !observed.some((entry) => entry.commands.length > 0) &&
        !projects.slice(index + 1).some((later) => later.preset !== python)
      ) {
        const allPaths = meta?.paths ?? project.paths;
        const jsNote = secondLanguageJsNoteForPythonAdapter(allPaths, repoRead ?? project.read);
        if (jsNote !== null) {
          answer = { ...answer, notes: [...(answer.notes ?? []), jsNote] };
        }
      }
      if (typeof answer === 'string') {
        refusedPresets.push({ folder, technology: preset.title, reason: answer });
      } else {
        for (const note of answer.notRun ?? []) {
          const { folder: module, file, reason } = note;
          const entry: TestsNotRun = {
            technology: preset.title,
            folder: posix.join(folder, module),
            file: posix.join(folder, file),
            reason: inFolder(reason, origin(reason)),
          };
          if (
            !notRun.some(
              (existing) =>
                existing.technology === entry.technology &&
                existing.folder === entry.folder &&
                existing.file === entry.file &&
                existing.reason === entry.reason,
            )
          ) {
            originalNotice.set(entry, { note, folder });
            notRun.push(entry);
            if (onlyNames.has(note)) onlyNames.add(entry);
          }
        }
        observed.push({
          folder,
          technology: preset.title,
          commands: answer.commands.map((command) => normalizeCommandCwd(folder, command)),
          // A member with no tests must not hide a suite in a nested package.
          withoutTests: (answer.withoutTests ?? [])
            .filter((empty) => preset !== javascript || empty === '.')
            .map((empty) => posix.join(folder, empty)),
        });
      }

      if (
        index === projects.length - 1 &&
        (refusedPresets.length === 0 || observed.some((entry) => entry.commands.length > 0))
      ) {
        const allPaths = meta?.paths ?? [...fallbackPaths].sort();
        const extra = accountForRepositoryTests({
          paths: allPaths,
          read: repoRead ?? (() => null),
          observed,
          notRun,
          refusedPresets,
          standaloneOnly: meta?.standaloneOnly ?? false,
        });
        for (const item of extra) {
          inferred?.add(item);
          notRun.push(item);
        }
      }

      if (
        typeof answer !== 'string' &&
        folder !== '.' &&
        answer.commands.some((command) => command.cwd !== undefined)
      ) {
        return {
          ...answer,
          commands: answer.commands.map((command) =>
            command.cwd === undefined
              ? command
              : { ...command, cwd: posix.join(folder, command.cwd) },
          ),
        };
      }
      return answer;
    };
    return { folder, preset: { ...preset, commands } };
  });
}

/** The outermost folders with a marker of each technology among the tracked `paths`. */
export function findProjects(
  paths: readonly string[],
  read?: (path: string) => string | null,
): readonly FoundProject[] {
  const own = paths.filter(
    (path) => !passedOver.test(path) && !testFolder.test(path) && !javascript.isCopiedMarker(path),
  );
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
    if (preset === python) {
      files = files.filter((file) => {
        const name = posix.basename(file);
        if (name === 'setup.cfg') return python.hasPytestFilePatterns(read?.(file) ?? '');
        if (name !== 'environment.yml' && name !== 'environment.yaml') return true;
        return read !== undefined && python.isCondaPythonEnv(read(file) ?? '');
      });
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
        // A plugin that needs its host cannot count standalone Gradle as a covered suite.
        if (
          preset === java &&
          read &&
          posix.basename(folder) === 'android' &&
          dart.needsAndroidHost({ paths, read }, posix.dirname(folder))
        )
          return false;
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
  let standaloneOnly = false;
  if (found.length === 0) {
    const titles = standaloneSuiteTitles(paths);
    if (titles.length > 0) {
      standaloneOnly = true;
      for (const title of titles) found.push({ folder: '.', preset: standaloneSuitePreset(title) });
    }
  }
  const projects = found.map((entry): FoundProject => {
    if (entry.preset === java) {
      const dartParent =
        entry.folder === 'android'
          ? '.'
          : entry.folder.endsWith('/android')
            ? entry.folder.slice(0, -'/android'.length)
            : null;
      if (
        dartParent !== null &&
        paths.includes(dartParent === '.' ? 'pubspec.yaml' : `${dartParent}/pubspec.yaml`)
      ) {
        const commands: Preset['commands'] = (project) => {
          const read = (repoPath: string) => project.read(posix.relative(entry.folder, repoPath));
          if (dart.needsAndroidHost({ paths, read }, dartParent))
            return { commands: [], environment: [] };
          return java.commands(project);
        };
        return { folder: entry.folder, preset: { ...java, commands } };
      }
    }
    if (entry.preset !== cpp) return entry;
    const others = found.filter(({ folder, preset }) => folder === entry.folder && preset !== cpp);
    if (!others.length) return entry;
    const commands: Preset['commands'] = (project) => {
      const answer = others.some(({ preset }) => preset === bazel)
        ? cpp.commands({ ...project, bazelOwns: (path) => isBazelTest(path, project.read) })
        : cpp.commands(project);
      if (
        typeof answer === 'string' ||
        answer.commands.length !== 1 ||
        answer.commands[0]?.name !== 'ctest' ||
        answer.commands[0].cwd ||
        !onlyCTestModule(project)
      )
        return answer;
      const tested = others.some(({ preset }) => {
        const other = preset.commands(project);
        return typeof other !== 'string' && other.commands.length > 0;
      });
      if (!tested) return answer;
      const note = {
        folder: '.',
        file: 'CMakeLists.txt',
        reason: 'includes CTest but no tracked CMake file registers a test',
      };
      return { commands: [], environment: [], notRun: [...(answer.notRun ?? []), note] };
    };
    return { folder: entry.folder, preset: { ...cpp, commands } };
  });
  metadataByFound.set(projects, { paths, standaloneOnly });
  return projects;
}
