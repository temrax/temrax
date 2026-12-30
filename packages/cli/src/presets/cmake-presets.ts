// The test presets of a CMake project, from `CMakePresets.json` and the files it includes
// (https://cmake.org/cmake/help/latest/manual/cmake-presets.7.html). `ctest --preset` alone cannot
// be used: it tests the project's own build folder, which may hold old programs. So the command
// builds a new folder and what chooses the tests is copied from here into it.
import { posix } from 'node:path';

/** How one run configures the project and which tests it starts. */
export interface TestBuild {
  readonly generator: string;
  /** Whether the generator already comes from a CMake configure preset. */
  readonly presetGenerator?: boolean;
  readonly options: readonly string[];
  readonly configuration: string | null;
  /** The arguments of `ctest` that choose the tests. */
  readonly filter: readonly string[];
  /** Explicit build job limit from `CMakePresets.json` `buildPresets`, or `null`. */
  readonly buildJobs?: number | null;
  /** Explicit test job limit from `CMakePresets.json` `testPresets.execution.jobs`, or `null`. */
  readonly testJobs?: number | null;
  /** Cache variables switched on by the matching configure preset. */
  readonly enabledOptions?: readonly string[];
}

export interface TestPreset extends TestBuild {
  readonly name: string;
}

export interface TestPresets {
  /** The visible test presets that one command can use. */
  readonly usable: readonly TestPreset[];
  /** The visible test presets with another name than their configure preset. */
  readonly misnamed: readonly string[];
  /** The visible configure presets that have no test preset. */
  readonly untested: readonly string[];
  /** Whether each of the `untested` ones names a toolchain file, which a plain build would miss. */
  readonly needToolchain: boolean;
}

type Fields = Readonly<Record<string, unknown>>;

const FILE = 'CMakePresets.json';
const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const textOf = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
const jobsOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
const isTruthyCacheVar = (entry: unknown): boolean => {
  const value = isFields(entry) ? entry['value'] : entry;
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (/^(?:ON|TRUE|YES|Y)$/iu.test(text)) return true;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text)) return false;
  const num = Number(text);
  return Number.isFinite(num) && num !== 0;
};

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
    const merged = Object.assign({}, ...inherited, { hidden: false }, preset) as Record<
      string,
      unknown
    >;
    for (const key of ['execution', 'cacheVariables']) {
      const groups = [...inherited, preset].map((entry) => entry[key]).filter(isFields);
      if (groups.length > 0) merged[key] = Object.assign({}, ...groups);
    }
    return merged;
  };
  return new Map([...written.keys()].map((name) => [name, complete(name, [])]));
}

const visible = (presets: ReadonlyMap<string, Fields>) =>
  [...presets].filter(([, preset]) => preset['hidden'] !== true);

const hasToolchain = (preset: Fields) =>
  textOf(preset['toolchainFile']) !== null ||
  Boolean(fieldsOf(preset['cacheVariables'])['CMAKE_TOOLCHAIN_FILE']);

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

function buildJobsOf(
  buildPresets: ReadonlyMap<string, Fields>,
  configureName: string,
): number | null {
  const same = buildPresets.get(configureName);
  if (same && same['configurePreset'] === configureName) {
    const direct = jobsOf(same['jobs']);
    if (direct !== null) return direct;
  }
  const matching = visible(buildPresets)
    .filter(([, preset]) => preset['configurePreset'] === configureName)
    .map(([, preset]) => jobsOf(preset['jobs']))
    .filter((jobs): jobs is number => jobs !== null);
  const unique = new Set(matching);
  return unique.size === 1 ? matching[0]! : null;
}

/**
 * The presets of the project, or the name of a file that cannot be read.
 *
 * `ctest` hands `--preset` on to the build and looks for a test preset of that name itself: the
 * first `--preset` counts in CMake 3, the last one in CMake 4.5. So one command can only use a test
 * preset that has the name of its configure preset. Its variables then reach the build and the tests.
 */
export function readPresets(
  read: (path: string) => string | null,
  commonGenerator: string,
): TestPresets | string {
  if (read(FILE) === null) return { usable: [], misnamed: [], untested: [], needToolchain: false };
  const files = readFiles(read);
  if (typeof files === 'string') return files;
  const configurePresets = presetsOf(files, 'configurePresets');
  const buildPresets = presetsOf(files, 'buildPresets');
  const tests = visible(presetsOf(files, 'testPresets'));
  const usable = tests.filter(([name, preset]) => preset['configurePreset'] === name);
  const tested = new Set(tests.map(([, preset]) => preset['configurePreset']));
  const untested = visible(configurePresets).filter(([name]) => !tested.has(name));
  return {
    usable: usable.map(([name, preset]) => {
      const configure = configurePresets.get(name);
      const configured = textOf(configure?.['generator']);
      const enabledOptions = Object.entries(fieldsOf(configure?.['cacheVariables']))
        .filter(([, value]) => isTruthyCacheVar(value))
        .map(([key]) => key);
      return {
        name,
        generator: configured ?? commonGenerator,
        presetGenerator: configured !== null,
        // The preset names a build folder inside the project. The fresh run folder takes its place.
        options: [`--preset=${name}`],
        configuration: textOf(preset['configuration']),
        filter: filterOf(preset),
        buildJobs: buildJobsOf(buildPresets, name),
        testJobs: jobsOf(fieldsOf(preset['execution'])['jobs']),
        ...(enabledOptions.length > 0 ? { enabledOptions } : {}),
      };
    }),
    misnamed: tests
      .filter(([name, preset]) => preset['configurePreset'] !== name)
      .map(([name]) => name),
    untested: untested.map(([name]) => name),
    needToolchain: untested.length > 0 && untested.every(([, preset]) => hasToolchain(preset)),
  };
}
