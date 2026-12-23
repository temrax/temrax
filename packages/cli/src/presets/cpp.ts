// The preset for C and C++ projects that build with CMake and register their tests with CTest.
// CTest writes JUnit XML by itself, so it needs no reader. It decides from tracked paths, the CMake
// files and `CMakePresets.json` alone and starts no process.
import { readPresets, type TestBuild, type TestPresets } from './cmake-presets.ts';
import { standaloneFolders, type CMakeFile } from './cmake-folders.ts';
import { testOptions } from './cmake-options.ts';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

export const title = 'C or C++';
export const markers = ['CMakeLists.txt', 'meson.build'];
/** A library of headers builds nothing itself, so its only project is often the one of its tests. */
export const onlyInTests = true;

/** It comes with every compiler on Linux and macOS. Ninja would have to be installed. */
const COMMON_GENERATOR = 'Unix Makefiles';
const REPORT = '{reports}/ctest.xml';

/** Where a build finds its compiler, its libraries and what it may keep between two runs. */
const environment = [
  'CC',
  'CXX',
  'CMAKE_PREFIX_PATH',
  'CMAKE_TOOLCHAIN_FILE',
  'CMAKE_C_COMPILER_LAUNCHER',
  'CMAKE_CXX_COMPILER_LAUNCHER',
  'CCACHE_DIR',
  'CPM_SOURCE_CACHE',
  'CTEST_PARALLEL_LEVEL',
  // CTest removes `MAKEFLAGS`, so this is the way to a parallel build with GNU Make.
  'GNUMAKEFLAGS',
  'VCPKG_ROOT',
  // The Microsoft compiler reads both from its developer prompt.
  'INCLUDE',
  'LIB',
];

const copiedProject =
  /(?:^|\/)(?:third[_-]?party|3rdparty|external|extern|vendor|deps|node_modules|subprojects)\//iu;
const cmakeFile = /(?:^|\/)CMakeLists\.txt$|\.cmake$/u;
const testRegistration =
  /^[ \t]*(?:enable_testing|include[ \t]*\([ \t]*CTest\b|\w*(?:add|discover)_g?tests?\b)/imu;
/** Code that looks like a test, by its folder or by its name. */
const testCode =
  /(?:^|\/)(?:(?:unit)?[Tt]ests?\/(?:.*\/)?[^/]*|test_[^/]*|[^/]*(?:_(?:unit)?tests?|Tests?))\.(?:c|cc|cpp|cxx)$/u;
/** One folder of these holds several configurations, so CTest has to be told which one it tests. */
const severalConfigurations = /Multi-Config$|^Visual Studio |^Xcode$/u;

/**
 * One command configures, builds and tests. The build folder is new for each run: in an old one a
 * failed build leaves the old programs, and CTest would run them and report success.
 */
function argumentsOf({ generator, options, configuration, filter }: TestBuild): readonly string[] {
  const several = severalConfigurations.test(generator);
  const tested = configuration ?? (several ? 'Debug' : null);
  const choice = tested === null ? [] : ['-C', tested];
  return [
    ...(several ? choice : []),
    '--build-and-test',
    '.',
    '{reports}/build',
    '--build-generator',
    generator,
    // CMake takes every following word up to `--test-command`.
    ...(options.length > 0 ? ['--build-options', ...options] : []),
    '--test-command',
    'ctest',
    ...choice,
    ...filter,
    '--output-on-failure',
    '--output-junit',
    REPORT,
  ];
}

/** What a word inside the quoted command of a printed line cannot hold. */
const needsQuotes = /[\s"'|&;<>$`()]/u;

/**
 * A line to copy, with one command for each folder. A refusal is printed as JSON, which would escape
 * double quotes, so a generator with a blank in its name becomes Ninja, and a filter that needs
 * quotes is left out: more tests run then, never fewer.
 */
function setupLine(builds: readonly TestBuild[], folders: readonly string[] = []): string {
  const commands = builds.map((build) => {
    const filter = build.filter.some((word) => needsQuotes.test(word)) ? [] : build.filter;
    const words = argumentsOf({ ...build, filter }).map((word) =>
      word === build.generator && needsQuotes.test(word) ? 'Ninja' : word,
    );
    return `--test-command 'ctest ${words.join(' ')}' --test-reports '${REPORT}'`;
  });
  const places = folders.map((folder) => `--test-folder '${folder}'`);
  return `\`temrax init ${[...commands, ...places].join(' ')}\``;
}

const LINE_HELP =
  'For another generator than Ninja change its name in temrax.config.json afterwards. ' +
  'Add --test-environment for each variable the build needs, such as VCPKG_ROOT, ' +
  'and --test-folder for a folder below the repository root.';

const commonBuild = (...options: readonly string[]): TestBuild => ({
  generator: COMMON_GENERATOR,
  options,
  configuration: null,
  filter: [],
});

const NAME_IT = 'Name the test command with --test-command and its reports with --test-reports.';

const SAME_NAME =
  'One ctest command can only use a test preset that has the name of its configure preset.';

function choosePreset({ usable, misnamed }: TestPresets): string {
  const lines = usable.map((preset) =>
    needsQuotes.test(preset.name)
      ? `The name ${preset.name} needs quotes, so it has no ready line.`
      : `For ${preset.name} run ${setupLine([preset])}.`,
  );
  return `CMakePresets.json has more than one test preset. Choose the one that counts. ${lines.join(' ')} ${misnamed.length > 0 ? `${SAME_NAME} Not so: ${misnamed.join(', ')}. ` : ''}${LINE_HELP}`;
}

function chooseBuild(
  { paths, read }: PresetProject,
  own: readonly CMakeFile[],
  registered: readonly CMakeFile[],
): { readonly build: TestBuild; readonly notRun: readonly NotRun[] } | string {
  const presets = readPresets(read, COMMON_GENERATOR);
  if (typeof presets === 'string')
    return `Temrax cannot read ${presets} of the CMake presets among the tracked files. ${NAME_IT}`;
  const { usable, misnamed, untested } = presets;
  const [preset] = usable;
  if (preset)
    return usable.length + misnamed.length > 1
      ? choosePreset(presets)
      : { build: preset, notRun: [] };
  if (misnamed.length + untested.length > 0)
    return `${SAME_NAME} CMakePresets.json has none, only ${[...misnamed, ...untested].join(', ')}. Add one to testPresets for the configure preset that counts, commit it and run temrax init again.`;
  if (paths.some((path) => /^conanfile\.(?:txt|py)$/u.test(path)))
    return (
      'This project gets its libraries from Conan. Run `conan install` first, then ' +
      `${setupLine([commonBuild('-DCMAKE_TOOLCHAIN_FILE=build/Release/generators/conan_toolchain.cmake', '-DCMAKE_BUILD_TYPE=Release')])} ` +
      `with the place of your toolchain file. ${LINE_HELP}`
    );
  const { deciding, other, notRun } = testOptions(own, registered);
  const on = (names: readonly string[]) => commonBuild(...names.map((name) => `-D${name}=ON`));
  const build = on(deciding);
  if (other.length > 0)
    return (
      `These options are off, and tests may depend on them: ${other.join(', ')}. ` +
      `To run the project as it is, run ${setupLine([build])}. ` +
      `To switch them on, run ${setupLine([on([...deciding, ...other])])} without those that skip tests or need a special device. ${LINE_HELP}`
    );
  if (deciding.length > 1)
    return (
      `The tests are switched off by the options ${deciding.join(', ')}. ` +
      `Run ${setupLine([build])} without those that do not belong to it. ${LINE_HELP}`
    );
  return { build, notRun };
}

const nothingToTest: PresetAnswer = { commands: [], environment: [] };

export function commands(project: PresetProject): PresetAnswer {
  const paths = project.paths.filter((path) => !copiedProject.test(path));
  const code = paths.find((path) => testCode.test(path));
  if (!paths.includes('CMakeLists.txt')) {
    const meson = paths
      .filter((path) => /(?:^|\/)meson\.build$/u.test(path))
      .find((path) => /^[ \t]*test\s*\(/mu.test(project.read(path) ?? ''));
    const found = meson ?? code;
    return found === undefined
      ? nothingToTest
      : `Found tests in ${found}. Temrax sets up CMake projects with CTest only. For Meson, Bazel or a Makefile name one command that builds and tests with --test-command and its JUnit reports with --test-reports.`;
  }
  const own: readonly CMakeFile[] = paths
    .filter((path) => cmakeFile.test(path))
    .map((path) => ({ path, text: project.read(path) ?? '' }));
  const registered = own.filter(({ text }) => testRegistration.test(text));
  if (registered.length === 0)
    return code === undefined
      ? nothingToTest
      : `Found test code such as ${code}, but no test is registered with CTest. Register it with add_test or gtest_discover_tests. Or name another test command with --test-command and its reports with --test-reports.`;
  const folders = standaloneFolders(own, registered);
  if (folders.length === 0)
    return `Found tests in ${registered[0]!.path}, but no CMakeLists.txt with a project() call above them. ${NAME_IT}`;
  const chosen = chooseBuild(project, own, registered);
  if (typeof chosen === 'string') return chosen;
  const { build, notRun } = chosen;
  if (folders.length > 1 || folders[0] !== '.') {
    const builds = folders.map((folder) => (folder === '.' ? build : commonBuild()));
    return (
      `Found CMake projects with tests of their own in ${folders.join(', ')}. No CMakeLists.txt above adds ` +
      `them with add_subdirectory. To test each of them run ${setupLine(builds, folders)}. ${LINE_HELP}`
    );
  }
  return {
    commands: [
      {
        name: 'ctest',
        tool: 'ctest',
        args: argumentsOf(build),
        format: 'junit-xml',
        reports: [{ files: REPORT }],
      },
    ],
    environment,
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}
