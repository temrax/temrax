// The test commands `temrax init` writes: those the caller names, or those the presets answer for
// the tracked files (`docs/design/test-commands.md`, "Setup"). Nothing of the project is started.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ConfigRefusal,
  mergeGovernanceSettings,
  operationSettings,
  resolveConfig,
} from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { TestCommandConfig } from '@temrax/schema/config';
import { resolveCommit, treePaths } from '@temrax/verify';
import { temraxCommand } from '../cli-name.ts';
import type { Host } from '../host.ts';
import { parseOptions, type OptionSpec, type ParsedOptions } from '../options.ts';
import { CliRefusal } from '../outcome.ts';
import {
  PYTHON_CACHE_TEST_COMMAND,
  PYTHON_PROJECT_FILES,
  PYTHON_TEST_COMMAND,
} from '../init-advice.ts';
import { CTEST_SCRIPT } from '../presets/cpp.ts';
import {
  findProjects,
  isBazelTest,
  type FoundProject,
  type TestsNotRun,
} from '../presets/index.ts';
import { UNITTEST_SCRIPT } from '../presets/python-unittest.ts';
import { profile as NEXTEST_PROFILE } from '../presets/rust.ts';
import type { PresetAnswer } from '../presets/types.ts';
import { gitExecutable } from '../settings.ts';
import { shellWord } from '../shell-word.ts';
import { commandWords } from './command-line.ts';
import { MAXIMUM_COMMANDS } from './limits.ts';
import { below, RUN_FOLDER } from './patterns.ts';
import { commandsOf, isCheckFormat, settingsProblem } from './settings.ts';

export const COMMAND_OPTIONS = {
  '--test-command': 'list',
  '--test-reports': 'list',
  '--test-folder': 'list',
  '--test-format': 'list',
  '--test-environment': 'list',
} as const satisfies OptionSpec;

export { MAXIMUM_COMMANDS };
export const MARKERLESS_COMBINED_NOTE_PREFIX =
  'To include the markerless Python tests with the configured suite, ';
const MAXIMUM_TEXT = 1024 * 1024;
const HOW =
  'Name the test command, for example: temrax init --test-command "mvn --batch-mode verify" --test-reports "**/target/surefire-reports/TEST-*.xml".';

export interface CommandSetup {
  readonly commands: readonly TestCommandConfig[];
  readonly environment: readonly string[];
  readonly withoutTests?: readonly NotCovered[];
}

/** The committed files of the checkout, or the names in a folder that is none. */
export async function projectFiles(host: Host, root: string) {
  if (lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
    const target = { repository: root, git: gitExecutable(host, parseOptions([], {})) };
    const head = await resolveCommit(target, 'HEAD');
    if (head !== null) return { committed: true, paths: await treePaths(target, head) };
  }
  const entries = readdirSync(root, { withFileTypes: true });
  return {
    committed: false,
    paths: entries.filter((entry) => entry.isFile()).map(({ name }) => name),
  };
}

function reader(root: string, folder: string) {
  return (path: string): string | null => {
    const file = join(root, folder, path);
    try {
      const stats = lstatSync(file);
      const real = realpathSync.native(file);
      if (!real.startsWith(realpathSync.native(root) + sep)) return null;
      return stats.isFile() && stats.size <= MAXIMUM_TEXT ? readFileSync(file, 'utf8') : null;
    } catch {
      return null;
    }
  };
}

/** An identifier for a step: small letters, digits and single hyphens. */
function identifier(text: string): string {
  const name = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^[^a-z]+/u, '')
    .slice(0, 28)
    .replace(/-$/u, '');
  return /^(?:|con|prn|aux|nul|com\d|lpt\d)$/u.test(name) ? 'tests' : name;
}

function unused(name: string, commands: readonly TestCommandConfig[]): string {
  const taken = new Set(commands.map((command) => command.name));
  let free = name;
  for (let count = 2; taken.has(free); count += 1) free = `${name}-${count}`;
  return free;
}

// The folder that belongs to a known wrapper. It decides which build tool the script loads.
const WRAPPER_FOLDERS = new Map([
  ['mvnw', '.mvn/wrapper/'],
  ['gradlew', 'gradle/wrapper/'],
]);

/** The name of a script without the ending of its Windows twin, to compare without case. */
const scriptName = (path: string) => path.toLowerCase().replace(/\.(?:cmd|bat)$/u, '');

const uncommitted = (name: string) =>
  new CliRefusal(
    'invalid_option',
    `Commit the project first. Setup looks up "${name}" among the committed files.`,
  );

/**
 * Refuses a name that Git does not hold in exactly this spelling. A name that differs only in case
 * words the refusal and decides nothing.
 */
function checkTracked(typed: string, tracked: readonly string[], option: string): void {
  if (tracked.includes(typed)) return;
  const alike = tracked.filter((path) => path.toLowerCase() === typed.toLowerCase()).sort();
  throw new CliRefusal(
    'invalid_option',
    alike.length === 0
      ? `Git tracks no "${typed}" for ${option}`
      : `Git tracks "${alike.join('" and "')}". Write ${alike.length === 1 ? 'it' : 'one of them'} exactly like that.`,
  );
}

/** The folders `depth` levels down that hold a tracked file. */
const foldersAt = (paths: readonly string[], depth: number): readonly string[] => [
  ...new Set(
    paths
      .map((path) => path.split('/'))
      .filter((parts) => parts.length > depth)
      .map((parts) => parts.slice(0, depth).join('/')),
  ),
];

/** The folder comes first and alone, then the script in exactly that folder. */
function checkPlace(tool: string, folder: string, paths: readonly string[]): void {
  const root = folder === '.';
  if (!root) checkTracked(folder, foldersAt(paths, folder.split('/').length), '--test-folder');
  if (tool.startsWith('./'))
    checkTracked((root ? '' : `${folder}/`) + tool.slice(2), paths, '--test-command');
}

/**
 * The files of a wrapper script, from the repository root: what a change delivers alone. Windows
 * opens the twin of the script in any case, so the list names it whatever its case.
 */
function wrapperOf(tool: string, folder: string, paths: readonly string[]): readonly string[] {
  const prefix = folder === '.' ? '' : `${folder}/`;
  const script = scriptName(prefix + tool.slice(2));
  const files = paths.filter((path) => scriptName(path) === script).sort();
  const loaded = WRAPPER_FOLDERS.get(scriptName(tool.slice(2)));
  if (loaded === undefined) return files;
  const loader = prefix + loaded;
  const folders = foldersAt(paths, loader.split('/').length - 1).map((path) => `${path}/`);
  return [...files, ...folders.filter((path) => path.toLowerCase() === loader.toLowerCase())];
}

/** The scripts whose further files setup does not know. A change to those is not held back. */
export const lonelyScripts = (commands: readonly TestCommandConfig[]) =>
  commands
    .filter(({ tool }) => tool.startsWith('./') && !WRAPPER_FOLDERS.has(scriptName(tool.slice(2))))
    .map(({ cwd, tool }) => (cwd === undefined ? tool.slice(2) : `${cwd}/${tool.slice(2)}`));

/** The commands the caller names, or `null` when no option names one. */
export function namedCommands(
  options: ParsedOptions,
  { committed, paths }: { readonly committed: boolean; readonly paths: readonly string[] },
): CommandSetup | null {
  const lines = options.values('--test-command');
  const given = Object.keys(COMMAND_OPTIONS).filter((name) => options.values(name).length > 0);
  if (given.length === 0) return null;
  if (lines.length === 0)
    throw new CliRefusal('missing_option', `option ${given[0]} needs --test-command`);
  if (options.values('--test-reports').length !== lines.length)
    throw new CliRefusal('invalid_option', 'give --test-reports once for each --test-command');
  // Once for every command, or once for all of them.
  const each = (name: '--test-folder' | '--test-format', fallback: string) => {
    const values = options.values(name);
    if (values.length > 1 && values.length !== lines.length)
      throw new CliRefusal('invalid_option', `give ${name} once, or once for each --test-command`);
    return (index: number) => values[index] ?? values[0] ?? fallback;
  };
  const folderOf = each('--test-folder', '.');
  const formatOf = each('--test-format', 'junit-xml');
  const commands: TestCommandConfig[] = [];
  for (const [index, line] of lines.entries()) {
    const [tool, ...args] = commandWords(line) ?? [];
    if (tool === undefined)
      throw new CliRefusal(
        'invalid_option',
        '--test-command takes one program with its arguments. Temrax starts it without a shell, so it takes no pipe, variable or second command.',
      );
    const folder = folderOf(index).replace(/^\.\/(?=.)|\/$/gu, '');
    if (!committed && (tool.startsWith('./') || folder !== '.'))
      throw uncommitted(folder === '.' ? tool : folder);
    checkPlace(tool, folder, paths);
    const files = options.values('--test-reports')[index]!;
    const format = formatOf(index);
    if (isCheckFormat(format) && files !== 'stdout')
      throw new CliRefusal(
        'invalid_option',
        '--test-format exit-code requires --test-reports stdout',
      );
    commands.push({
      name: unused(identifier(tool), commands),
      ...(folder === '.' ? {} : { cwd: folder }),
      tool,
      ...(tool.startsWith('./') ? { wrapper: wrapperOf(tool, folder, paths) } : {}),
      args,
      format,
      reports: files === 'stdout' ? files : [{ files }],
    });
  }
  return { commands, environment: [...new Set(options.values('--test-environment'))] };
}

export function untestedFolders({
  project,
  answer,
}: {
  project: FoundProject;
  answer: PresetAnswer;
}): NotCovered[] {
  if (typeof answer === 'string') return [];
  const technology = project.preset.title;
  return (answer.withoutTests ?? []).map((path) => ({
    technology,
    folder: posix.join(project.folder, path),
    ...(technology === 'JavaScript' && path !== '.' ? { workspaceMember: true as const } : {}),
  }));
}

export interface NotCovered {
  readonly workspaceMember?: true;
  readonly technology: string;
  readonly folder: string;
}

const placeOf = ({ preset, folder }: FoundProject) =>
  `${preset.title} in ${folder === '.' ? 'the repository root' : `"${folder}"`}`;

const IGNORED_COUNT_DIRS =
  /(?:^|\/)(?:\.git|\.github|node_modules|vendor|_vendored|deps|third_party|fixtures|examples?|samples?|docs|testdata|\.?venv|target|build|dist|bin|obj)\//iu;

const UNTRACKED_PYTHON_TEST_IGNORED =
  /(?:^|\/)(?:\.git|\.github|node_modules|vendor|_vendored|deps|third_party|fixtures|examples?|samples?|docs|testdata|\.?venv|target|build|dist|bin|obj)\//iu;
const MARKERLESS_PYTHON_TEST = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;

const RUST_TEST_MARKER = /#\[(?:cfg\(\s*test\s*\)|(?:\w+::)*test\b)\]/u;

function isTestFileForTechnology(
  title: string,
  relPath: string,
  read: (path: string) => string | null,
  refused = false,
): boolean {
  if (title === 'Bazel') return isBazelTest(relPath, read);
  if (IGNORED_COUNT_DIRS.test(relPath)) return false;
  switch (title) {
    case 'JavaScript':
    case 'TypeScript':
      return (
        !/\.d\.[cm]?ts$/iu.test(relPath) &&
        (/(?:[._-](?:test|spec)|(?:^|\/)(?:test[-_][^/]*|test))\.[cm]?[jt]sx?$/iu.test(relPath) ||
          /(?:^|\/)(?:__tests__|tests?|specs?)\/.*\.[cm]?[jt]sx?$/iu.test(relPath))
      );
    case 'Python':
      return (
        (refused
          ? /(?:^|\/)(?:test_[^/]*|[^/]*_test|tests)\.py$/u
          : /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u
        ).test(relPath) ||
        /(?:^|\/)features\/.*\.feature$/u.test(relPath) ||
        /\.robot$/u.test(relPath)
      );
    case 'Go':
      return /(?:^|\/)[^._][^/]*_test\.go$/u.test(relPath);
    case 'Java or Kotlin':
      return (
        /(?:^|\/)src\/[^/]*[tT]est[^/]*\/.*\.(?:java|kt|groovy)$/u.test(relPath) ||
        /(?:^|\/)(?:Test[^/]*|[^/]*(?:Test|Tests|TestCase|IT|ITCase))\.(?:java|kt|groovy)$/u.test(
          relPath,
        )
      );
    case '.NET':
      return (
        /(?:^|\/)(?:Test[^/]*|[^/]*(?:Test|Tests|Spec|Specs))\.(?:cs|fs|vb)$/iu.test(relPath) ||
        /(?:^|\/)(?:tests?|specs?|[^/]*\.Tests?)\/.*\.(?:cs|fs|vb)$/iu.test(relPath)
      );
    case 'Rust':
      if (/(?:^|\/)tests?\/.*\.rs$/u.test(relPath) || /(?:^|\/)[^/]*_test\.rs$/u.test(relPath))
        return true;
      return relPath.endsWith('.rs') && RUST_TEST_MARKER.test(read(relPath) ?? '');
    case 'C or C++':
      return (
        /(?:^|\/)(?:tests?|specs?)\/.*\.(?:c|cc|cpp|cxx|h|hpp)$/iu.test(relPath) ||
        /(?:^|\/)(?:test_[^/]*|[^/]*(?:_test|Test|Tests))\.(?:c|cc|cpp|cxx)$/u.test(relPath)
      );
    case 'PHP':
      return (
        /(?:^|\/)(?:tests?|specs?)\/.*\.php$/iu.test(relPath) ||
        /(?:^|\/)[^/]*Test\.php$/u.test(relPath)
      );
    case 'Ruby':
      return (
        /(?:^|\/)(?:spec|test)\/.*_(?:spec|test)\.rb$/u.test(relPath) ||
        /(?:^|\/)(?:test_[^/]*|[^/]*_(?:spec|test)|runner)\.rb$/u.test(relPath) ||
        /(?:^|\/)features\/.*\.feature$/u.test(relPath)
      );
    case 'Elixir':
      return /_test\.exs$/u.test(relPath);
    case 'Scala':
      return (
        /(?:^|\/)src\/test\/.*\.(?:scala|java)$/u.test(relPath) ||
        /(?:^|\/)[^/]*(?:Spec|Suite|Test)\.scala$/u.test(relPath)
      );
    case 'Swift':
      return (
        /(?:^|\/)Tests\/.*\.swift$/u.test(relPath) || /(?:^|\/)[^/]*Tests?\.swift$/u.test(relPath)
      );
    case 'Dart or Flutter':
      return /_test\.dart$/u.test(relPath);
    default:
      return (
        /(?:^|\/)(?:tests?|specs?|__tests__)\//iu.test(relPath) ||
        /(?:^|\/)(?:test_[^/]*|[^/]*(?:[._-](?:test|spec)|Test|Tests|Spec))\.[A-Za-z0-9]+$/u.test(
          relPath,
        )
      );
  }
}

/** Count a path only at its nearest project folder. Command discovery still sees the whole tree. */
function filesToCount(folder: string, paths: readonly string[], folders: ReadonlySet<string>) {
  if (folders.size === 1) return paths;
  const prefix = folder === '.' ? '' : `${folder}/`;
  return paths.filter((path) => {
    for (let end = path.indexOf('/'); end >= 0; end = path.indexOf('/', end + 1)) {
      if (folders.has(prefix + path.slice(0, end))) return false;
    }
    return true;
  });
}

function projectTestFileCount(
  project: FoundProject,
  paths: readonly string[],
  read: (path: string) => string | null,
  refused = false,
): number {
  let count = 0;
  for (const rel of paths) {
    if (isTestFileForTechnology(project.preset.title, rel, read, refused)) count += 1;
  }
  return count;
}

function markerFileOf(project: FoundProject, paths: readonly string[]): string {
  const matchers = project.preset.markers.map(
    (marker) =>
      new RegExp(
        `^${marker
          .split('*')
          .map((part) => part.replace(/[\\^$.+?()[\]{}|]/gu, '\\$&'))
          .join('.*')}$`,
        'u',
      ),
  );
  const direct = below(project.folder, paths)
    .filter((rel) => !rel.includes('/') && matchers.some((matcher) => matcher.test(rel)))
    .sort();
  if (direct.length > 0) return posix.join(project.folder, direct[0]!);
  return project.folder;
}

/**
 * The commands of the presets. `adapter` is the installed adapter that fits the root alone.
 * By V1.114 Rule 1, a refused side part never stops a larger covered part: when covered parts hold
 * at least as many test files as refused parts (and at least one test file), setup continues and
 * names every refused part under `notRun`. Otherwise setup refuses with the largest refused part
 * first and names every refusal.
 */
function markerlessPythonFolders(
  projects: readonly FoundProject[],
  paths: readonly string[],
): readonly {
  readonly folder: string;
  readonly file: string;
  readonly testFiles: number;
}[] {
  const pythonFolders = projects
    .filter(({ preset }) => preset.title === 'Python')
    .map(({ folder }) => folder);
  if (projects.length === 0 || pythonFolders.includes('.')) return [];
  const coveredByPython = (path: string) =>
    pythonFolders.some((folder) => path.startsWith(`${folder}/`));
  const byFolder = new Map<string, string[]>();
  for (const path of paths) {
    if (UNTRACKED_PYTHON_TEST_IGNORED.test(path) || coveredByPython(path)) continue;
    if (!MARKERLESS_PYTHON_TEST.test(path)) continue;
    const base = posix.basename(path);
    if (base === '__init__.py' || base === 'conftest.py') continue;
    let dir = posix.dirname(path);
    const parentBase = posix.basename(dir);
    if (parentBase === 'tests' || parentBase === 'test') {
      const above = posix.dirname(dir);
      dir = above === '.' ? '.' : above;
    }
    const list = byFolder.get(dir) ?? [];
    list.push(path);
    byFolder.set(dir, list);
  }
  return [...byFolder.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, files]) => ({ folder, file: files[0]!, testFiles: files.length }));
}

// Characters that sh/bash/zsh, PowerShell, or cmd.exe expand or treat as quote boundaries inside
// double quotes (matching `shell-word.ts`: "$", "`", "%", "!", "\"", "\\", control chars, and
// PowerShell typographic quotes).
const UNSAFE_DOUBLE_QUOTED = /[\u0000-\u001f\u007f"$`\\!%\u201c\u201d\u201e\u2018\u2019]/u;

function commandLineOf(tool: string, args: readonly string[] | undefined): string | null {
  const words = [tool, ...(args ?? [])];
  const parts: string[] = [];
  for (const word of words) {
    if (word.length === 0 || UNSAFE_DOUBLE_QUOTED.test(word)) return null;
    if (/[\s']/u.test(word)) {
      if (word.includes("'")) return null;
      parts.push(`'${word}'`);
    } else {
      parts.push(word);
    }
  }
  const line = parts.join(' ');
  return isDeepStrictEqual(commandWords(line), words) ? line : null;
}

function combinedMarkerlessInitLine(
  covered: readonly {
    readonly project: FoundProject;
    readonly answer: Exclude<PresetAnswer, string>;
  }[],
  keptCovered: boolean,
  markerlessPython: readonly { readonly folder: string }[],
): string | null {
  if (!keptCovered) return null;
  const entries: {
    readonly line: string;
    readonly report: string;
    readonly format: string;
    readonly folder: string;
  }[] = [];
  const environment = new Set<string>();
  for (const { project, answer } of covered) {
    for (const name of answer.environment) environment.add(name);
    for (const command of answer.commands) {
      if (command.paths && command.paths.length > 0) return null;
      if (command.wrapper !== undefined && !command.tool.startsWith('./')) return null;
      if (
        command.args?.some((arg) => arg === CTEST_SCRIPT || arg === UNITTEST_SCRIPT) ||
        (command.tool === 'cargo' &&
          command.args?.[0] === 'nextest' &&
          command.args.includes(NEXTEST_PROFILE))
      )
        return null;
      const line = commandLineOf(command.tool, command.args);
      if (line === null) return null;
      const report =
        command.reports === 'stdout'
          ? 'stdout'
          : command.reports.length === 1 &&
              command.reports[0]!.modules === undefined &&
              command.reports[0]!.optional !== true
            ? (command.reports[0]?.files ?? null)
            : null;
      if (report === null || UNSAFE_DOUBLE_QUOTED.test(report)) return null;
      const folder = command.cwd ?? project.folder;
      entries.push({
        line,
        report,
        format: command.format,
        folder,
      });
    }
  }
  const seenFolders = new Set<string>();
  for (const { folder } of markerlessPython) {
    if (seenFolders.has(folder)) continue;
    seenFolders.add(folder);
    entries.push({
      line: PYTHON_CACHE_TEST_COMMAND,
      report: '{reports}/pytest.xml',
      format: 'junit-xml',
      folder,
    });
  }
  if (entries.length === 0 || entries.length > MAXIMUM_COMMANDS) return null;
  const needsFormat = entries.some(({ format }) => format !== 'junit-xml');
  const needsFolder = entries.some(({ folder }) => folder !== '.');
  const flags: string[] = [];
  for (const entry of entries) {
    flags.push(
      `--test-command "${entry.line}"`,
      entry.report === 'stdout' ? '--test-reports stdout' : `--test-reports "${entry.report}"`,
    );
    if (needsFormat) flags.push(`--test-format ${entry.format}`);
    if (needsFolder) {
      const folderWord = shellWord(entry.folder);
      if (folderWord === null) return null;
      flags.push(`--test-folder ${folderWord}`);
    }
  }
  for (const name of environment) {
    const envWord = shellWord(name);
    if (envWord === null) return null;
    flags.push(`--test-environment ${envWord}`);
  }
  return `${temraxCommand('init')} ${flags.join(' ')}`;
}

export function recognizedCommands(
  root: string,
  paths: readonly string[],
  adapter: 'node' | 'python' | null,
  projects: readonly FoundProject[] = findProjects(paths),
): {
  readonly setup: CommandSetup | null;
  readonly notCovered: readonly NotCovered[];
  readonly notes: readonly string[];
  readonly notRun?: readonly TestsNotRun[];
} {
  const own = { node: 'JavaScript', python: 'Python' };
  const folders = new Set(projects.map(({ folder }) => folder));
  const found = projects.map((project, order) => {
    const read = reader(root, project.folder);
    const projectPaths = below(project.folder, paths);
    const answer = project.preset.commands({
      paths: projectPaths,
      read,
    });
    const isRefused = typeof answer === 'string';
    const countPaths = filesToCount(project.folder, projectPaths, folders);
    const genericCount = projectTestFileCount(project, countPaths, read, isRefused);
    // A preset can own tests through a nested build, such as a Flutter plugin's Android host.
    const testFiles = isRefused
      ? Math.max(
          genericCount,
          project.preset.refusedTestFiles?.({ paths: projectPaths, read }) ?? 0,
        )
      : (answer.testFiles ?? genericCount);
    return { project, order, answer, testFiles };
  });
  const refused = found.filter(
    (
      item,
    ): item is (typeof found)[number] & {
      readonly answer: string;
    } => typeof item.answer === 'string',
  );
  const markerlessPython = markerlessPythonFolders(projects, paths);
  const covered = found.filter(
    ({ answer }) => typeof answer !== 'string' && answer.commands.length > 0,
  );
  const kept =
    adapter === null
      ? undefined
      : found.find(
          ({ project, answer }) =>
            project.folder === '.' &&
            project.preset.title === own[adapter] &&
            typeof answer !== 'string' &&
            answer.keepAdapter !== false,
        );
  const stays = kept !== undefined;
  const others =
    adapter === null || !stays
      ? []
      : covered.filter(({ project }) => project.preset.title !== own[adapter]);
  const refusedNotRun: TestsNotRun[] = [];
  let retainedCombinedNote: string | null = null;
  if (refused.length > 0 || markerlessPython.length > 0) {
    const activeCovered = new Set(covered);
    // A root marker alone does not cover a suite. A test command can use custom filenames.
    // JavaScript presets already list every runnable command in covered. A tests/ helper alone is no command.
    if (kept && kept.project.preset.title !== 'JavaScript' && kept.testFiles > 0)
      activeCovered.add(kept);
    const coveredTestFiles = [...activeCovered].reduce((sum, item) => sum + item.testFiles, 0);
    const refusedTestFiles =
      refused.reduce((sum, item) => sum + item.testFiles, 0) +
      markerlessPython.reduce((sum, item) => sum + item.testFiles, 0);
    const coveredWins =
      activeCovered.size > 0 &&
      ((coveredTestFiles > 0 && coveredTestFiles >= refusedTestFiles) ||
        (kept !== undefined &&
          activeCovered.has(kept) &&
          coveredTestFiles === 0 &&
          refused.length === 0));
    const keptCovered = kept === undefined || covered.includes(kept);
    const combinedLine =
      refused.length === 0 && activeCovered.size > 0 && markerlessPython.length > 0
        ? combinedMarkerlessInitLine(
            covered.flatMap((item) =>
              typeof item.answer === 'string'
                ? []
                : [{ project: item.project, answer: item.answer }],
            ),
            keptCovered,
            markerlessPython,
          )
        : null;
    if (!coveredWins) {
      const refusalEntries: {
        readonly testFiles: number;
        readonly order: number;
        readonly message: string;
      }[] = [
        ...refused.map(({ project, answer, testFiles, order }) => ({
          testFiles,
          order,
          message: `Found ${placeOf(project)}. ${answer}`,
        })),
        ...markerlessPython.map(({ folder, file, testFiles }, index) => ({
          testFiles,
          order: found.length + index,
          message:
            `${JSON.stringify(file)} matches a Python test filename. Found Python tests without a project file in ${folder === '.' ? 'the repository root' : `"${folder}"`}? Add a Python project file (${PYTHON_PROJECT_FILES}). ` +
            (activeCovered.size > 0
              ? index === 0 && combinedLine !== null
                ? `Alternatively, name every test command of the repository with --test-command and --test-reports, for example: ${combinedLine}.`
                : 'Alternatively, name every test command of the repository with --test-command and --test-reports.'
              : `If pytest collects your tests, you can instead run temrax init --test-command "${PYTHON_TEST_COMMAND}" --test-reports "{reports}/pytest.xml". For another runner, pass --test-command and --test-reports.`),
        })),
      ];
      const ordered = refusalEntries.sort((a, b) => b.testFiles - a.testFiles || a.order - b.order);
      throw new CliRefusal('stack_unsupported', ordered.map(({ message }) => message).join(' '));
    }
    for (const { project, answer } of refused) {
      refusedNotRun.push({
        technology: project.preset.title,
        folder: project.folder,
        file: markerFileOf(project, paths),
        reason: `could not be configured automatically: ${answer}`,
      });
    }
    const keepsBuiltIn = stays && others.length === 0;
    if (keepsBuiltIn && combinedLine !== null) {
      retainedCombinedNote = `${MARKERLESS_COMBINED_NOTE_PREFIX}add a Python project file (${PYTHON_PROJECT_FILES}), or delete temrax.config.json (if you have no custom settings to keep) and run: ${combinedLine}.`;
    }
    for (const [index, { folder, file }] of markerlessPython.entries()) {
      refusedNotRun.push({
        technology: 'Python',
        folder,
        file,
        reason:
          index === 0 && !keepsBuiltIn && combinedLine !== null
            ? `has Python test files without a Python project file (${PYTHON_PROJECT_FILES}). To include these tests with the configured suites, add a Python project file, or delete temrax.config.json (if you have no custom settings to keep) and run: ${combinedLine}`
            : `has Python test files without a Python project file (${PYTHON_PROJECT_FILES})`,
      });
    }
  }
  const notCovered = others.map(({ project }) => ({
    technology: project.preset.title,
    folder: project.folder,
  }));
  const withoutTests: NotCovered[] = [];
  for (const item of found) {
    for (const folder of untestedFolders(item)) {
      withoutTests.push(folder);
      // A retained adapter already lists the entire project when it skips its commands.
      if (!others.includes(item)) notCovered.push(folder);
    }
  }
  const collectNotes = (source: readonly { readonly answer: unknown }[]) => {
    const set = new Set<string>();
    for (const { answer } of source) {
      if (typeof answer === 'string' || typeof answer !== 'object' || answer === null) continue;
      const list = (answer as { readonly notes?: readonly string[] }).notes ?? [];
      for (const note of list) {
        const trimmed = note.trim();
        if (trimmed.length > 0) set.add(trimmed);
      }
    }
    return [...set];
  };
  const extraNotRun = refusedNotRun.length > 0 ? { notRun: refusedNotRun } : {};
  if (stays && others.length === 0)
    return {
      setup: null,
      notCovered,
      notes: retainedCombinedNote
        ? [...collectNotes([kept]), retainedCombinedNote]
        : collectNotes([kept]),
      ...extraNotRun,
    };
  if (found.length > 0 && covered.length === 0) {
    const folders = withoutTests.map(({ folder }) => `"${folder}"`).join(', ');
    throw new CliRefusal(
      'stack_unknown',
      `Found ${found.map(({ project }) => placeOf(project)).join(', ')}, but no test${folders ? ' in ' + folders : ''}. ${HOW}`,
    );
  }
  if (covered.length === 0) return { setup: null, notCovered: [], notes: [], ...extraNotRun };

  const commands: TestCommandConfig[] = [];
  const environment = new Set<string>();
  const notes = collectNotes(kept ? [kept, ...covered] : covered);
  for (const { project, answer } of covered) {
    if (typeof answer === 'string') continue;
    for (const name of answer.environment) environment.add(name);
    const root = project.folder === '.';
    for (const { name, wrapper, ...command } of answer.commands) {
      const taken = commands.some((other) => other.name === name);
      commands.push({
        name: unused(taken ? identifier(`${name}-${project.folder}`) : name, commands),
        ...(root ? {} : { cwd: project.folder }),
        ...command,
        ...(wrapper
          ? { wrapper: wrapper.map((path) => (root ? path : `${project.folder}/${path}`)) }
          : {}),
      });
    }
  }
  if (commands.length > MAXIMUM_COMMANDS)
    throw new CliRefusal(
      'stack_unsupported',
      `Found ${commands.length} projects, and Temrax runs at most ${MAXIMUM_COMMANDS} test commands. ${HOW}`,
    );
  const setup = {
    commands,
    environment: [...environment],
    ...(withoutTests.length ? { withoutTests } : {}),
  };
  return { setup, notCovered, notes, ...extraNotRun };
}

export const noProject = () =>
  new CliRefusal('stack_unknown', `Temrax recognizes no project here. ${HOW}`);

/** Before the first commit nobody knows which files belong to a wrapper script. */
export function checkCommitted(commands: readonly TestCommandConfig[], committed: boolean): void {
  const script = commands.find(({ wrapper }) => wrapper !== undefined);
  if (script && !committed) throw uncommitted(script.tool);
}

/** Refuses commands that verification would refuse later, before setup writes a file. */
export function checkCommands(
  text: string,
  origin?: { readonly fromCaller?: boolean; readonly hint?: string },
): void {
  let problem;
  try {
    problem = settingsProblem(evidenceSettings(resolveConfig({ project: text })).stack);
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    if (error.code === 'environment_name')
      throw new CliRefusal(
        'invalid_option',
        '--test-environment names a variable that may carry a credential or change Temrax itself',
      );
    throw new CliRefusal(
      'invalid_option',
      origin?.fromCaller === false
        ? `Automatic setup produced a test command that Temrax could not accept without --test-command options. ${origin.hint ?? 'Name the test command explicitly with --test-command and --test-reports, or run "temrax init --help" for examples.'}`
        : '--test-command takes a program on PATH such as mvn, or ./name for a script in its folder. --test-reports takes a path or a pattern below that folder, with a fixed folder name before a wildcard, such as "target/*.xml", or "{reports}/*.xml".',
    );
  }
  if (problem)
    throw new CliRefusal(
      'invalid_option',
      problem.detail['reason'] === 'exit_code_requires_stdout'
        ? 'Format "exit-code" requires "reports": "stdout" (--test-reports stdout).'
        : origin?.fromCaller === false
          ? `Automatic setup produced a report format that Temrax has no reader for. ${origin.hint ?? 'Name the test command explicitly with --test-command and --test-reports.'}`
          : 'Temrax has no reader for the report format in --test-format',
    );
}

/**
 * The project's configuration when it already names test commands and requires what setup requires.
 * Running setup again then checks the installation and leaves the commands alone.
 */
export function ownCommands(root: string): string | null {
  const text = reader(root, '.')('temrax.config.json');
  if (text === null) return null;
  try {
    const config = resolveConfig({ project: text });
    const { stack, verify } = evidenceSettings(config);
    return commandsOf(stack).length > 0 &&
      settingsProblem(stack) === null &&
      operationSettings(config).mode === 'single-user' &&
      verify.effectLevel === 'required' &&
      mergeGovernanceSettings(config).gate.effectLevel === 'required'
      ? text
      : null;
  } catch (error) {
    if (error instanceof ConfigRefusal) return null;
    throw error;
  }
}

/** The report patterns inside the checkout. Git has to ignore the files they name. */
export const reportsInCheckout = (commands: readonly TestCommandConfig[]) =>
  commands.flatMap(({ cwd, reports }) =>
    reports === 'stdout'
      ? []
      : reports
          .filter(({ files }) => !files.startsWith(RUN_FOLDER))
          .map(({ files }) => (cwd === undefined ? files : `${cwd}/${files}`)),
  );
