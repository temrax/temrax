// The presets of a CMake project that can run its tests, from `CMakePresets.json` and the files it
// includes (https://cmake.org/cmake/help/latest/manual/cmake-presets.7.html). `ctest --preset`
// itself cannot be used: it wants the project's own build folder, which may hold old programs. So
// what decides about the tests is copied from here into the command.
import { posix } from 'node:path';

/** How one run configures the project and which tests it starts. */
export interface TestBuild {
  /** The preset it comes from, `null` without one. */
  readonly name: string | null;
  readonly configurePreset?: string;
  readonly generator: string;
  readonly options: readonly string[];
  readonly configuration: string | null;
  /** The arguments of `ctest` that choose the tests. */
  readonly filter: readonly string[];
  /** The test preset sets variables, which only `ctest --preset` would pass on. */
  readonly ownEnvironment: boolean;
}

type Fields = Readonly<Record<string, unknown>>;

const FILE = 'CMakePresets.json';
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

function parsed(text: string): Fields | null {
  try {
    const value: unknown = JSON.parse(text.replace(/^\uFEFF/u, ''));
    return isFields(value) ? value : null;
  } catch {
    return null;
  }
}

/** The file and everything it includes, or the name of the file that cannot be read. */
function readFiles(read: (path: string) => string | null): readonly Fields[] | string {
  const files = new Map<string, Fields>();
  const waiting = [FILE];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    if (files.has(path)) continue;
    const file = parsed(read(path) ?? '');
    if (file === null) return path;
    files.set(path, file);
    for (const included of listOf(file['include']))
      waiting.push(posix.join(posix.dirname(path), String(included)));
  }
  return [...files.values()];
}

/** The presets of one kind by name, each with what it inherits. The first parent wins. */
function presetsOf(files: readonly Fields[], kind: string): ReadonlyMap<string, Fields> {
  const written = new Map(
    files
      .flatMap((file) => listOf(file[kind]))
      .filter(isFields)
      .map((preset) => [String(preset['name']), preset]),
  );
  const complete = (name: string, seen: readonly string[]): Fields => {
    const preset = written.get(name);
    if (preset === undefined || seen.includes(name)) return {};
    const inherits = preset['inherits'];
    const parents = typeof inherits === 'string' ? [inherits] : listOf(inherits).map(String);
    const inherited = parents.map((parent) => complete(parent, [...seen, name])).reverse();
    // A child of a hidden preset is visible unless it says otherwise itself.
    return Object.assign({}, ...inherited, { hidden: false }, preset) as Fields;
  };
  return new Map([...written.keys()].map((name) => [name, complete(name, [])]));
}

const visible = (presets: ReadonlyMap<string, Fields>) =>
  [...presets].filter(([, preset]) => preset['hidden'] !== true);

function filterOf(preset: Fields): readonly string[] {
  const filter = fieldsOf(preset['filter']);
  const include = fieldsOf(filter['include']);
  const exclude = fieldsOf(filter['exclude']);
  return [
    ['-R', textOf(include['name'])] as const,
    ['-L', textOf(include['label'])] as const,
    ['-E', textOf(exclude['name'])] as const,
    ['-LE', textOf(exclude['label'])] as const,
  ].flatMap(([option, value]) => (value === null ? [] : [option, value]));
}

/**
 * The visible test presets, or the visible configure presets of a project without test presets.
 * Empty without either; a text when a file cannot be read.
 */
export function readPresets(
  read: (path: string) => string | null,
  commonGenerator: string,
): readonly TestBuild[] | string {
  if (read(FILE) === null) return [];
  const files = readFiles(read);
  if (typeof files === 'string')
    return `Temrax cannot read "${files}" of the CMake presets among the tracked files. Name the test command with --test-command and its reports with --test-reports.`;
  const configurePresets = presetsOf(files, 'configurePresets');
  const tests = visible(presetsOf(files, 'testPresets'));
  const chosen =
    tests.length > 0
      ? tests
      : visible(configurePresets).map(([name]): [string, Fields] => [
          name,
          { configurePreset: name },
        ]);
  return chosen.map(([name, preset]) => {
    const configurePreset = String(preset['configurePreset']);
    return {
      name,
      configurePreset,
      generator: textOf(configurePresets.get(configurePreset)?.['generator']) ?? commonGenerator,
      // The preset names a build folder inside the project. The current folder, new for this run,
      // takes its place.
      options: [`--preset=${configurePreset}`, '-B.'],
      configuration: textOf(preset['configuration']),
      filter: filterOf(preset),
      ownEnvironment: Object.keys(fieldsOf(preset['environment'])).length > 0,
    };
  });
}
