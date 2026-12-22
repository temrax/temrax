// The preset for C and C++: what it answers for tracked files, and what the base decides for real
// reports of CTest 3.28.3 (`docs/technologies/cpp.md`).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandWords } from '../src/commands/command-line.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { commands } from '../src/presets/cpp.ts';

type Files = Readonly<Record<string, string>>;

const project = (files: Files) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});
const TOP = 'cmake_minimum_required(VERSION 3.21)\nproject(shop C CXX)\n';
const shop = {
  'CMakeLists.txt': `${TOP}include(CTest)\nadd_subdirectory(billing)\n`,
  'billing/CMakeLists.txt': 'gtest_discover_tests(billing_test)\n',
};
const presetFile = (presets: object) => ({ 'CMakePresets.json': JSON.stringify(presets) });
const NOTHING = { commands: [], environment: [] };

function commandOf(files: Files) {
  const answer = commands(project(files));
  assert.ok(typeof answer !== 'string', `expected a command, not: ${String(answer)}`);
  assert.equal(answer.commands.length, 1);
  return { ...answer.commands[0]!, environment: answer.environment };
}
function refusalOf(files: Files) {
  const answer = commands(project(files));
  assert.ok(typeof answer === 'string', 'expected a refusal');
  return answer;
}
/** The words of every printed line, copied from the JSON a refusal is printed as. */
function linesOf(refusal: string) {
  const lines = JSON.stringify(refusal).match(/(?<=`)temrax init [^`]+(?=`)/gu) ?? [];
  return lines.map((line) => {
    const [, , option, command, ...rest] = commandWords(line)!;
    assert.equal(option, '--test-command');
    assert.deepEqual(rest, ['--test-reports', '{reports}/ctest.xml']);
    return commandWords(command!)!;
  });
}
const END = ['--output-on-failure', '--output-junit', '{reports}/ctest.xml'];
const buildWith = (generator: string, ...options: readonly string[]) => [
  ...['--build-and-test', '.', '{reports}/build', '--build-generator', generator],
  ...(options.length > 0 ? ['--build-options', ...options] : []),
  ...['--test-command', 'ctest'],
];

test('a CMake project is built in a new folder outside the checkout and then tested', () => {
  const { environment, ...command } = commandOf(shop);
  assert.deepEqual(command, {
    name: 'ctest',
    tool: 'ctest',
    args: [...buildWith('Unix Makefiles'), ...END],
    format: 'junit-xml',
    reports: [{ files: '{reports}/ctest.xml' }],
  });
  for (const name of ['CC', 'CXX', 'VCPKG_ROOT', 'GNUMAKEFLAGS'])
    assert.ok(environment.includes(name), name);
});

test('the only test preset gives the generator, the configuration and the choice of tests', () => {
  const presets = {
    version: 4,
    include: ['cmake/base.json'],
    configurePresets: [{ name: 'ci', inherits: 'base' }],
    testPresets: [
      { name: 'base', hidden: true, filter: { exclude: { name: '^slow', label: 'device' } } },
      { name: 'ci', configurePreset: 'ci', inherits: ['base'], configuration: 'Release' },
    ],
  };
  const base = { configurePresets: [{ name: 'base', hidden: true, generator: 'Ninja' }] };
  const files = { ...shop, ...presetFile(presets), 'cmake/base.json': JSON.stringify(base) };
  assert.deepEqual(commandOf(files).args, [
    ...buildWith('Ninja', '--preset=ci', '-B.'),
    ...['-C', 'Release', '-E', '^slow', '-LE', 'device'],
    ...END,
  ]);
});

test('a preset without a generator gets the common one', () => {
  const presets = {
    version: 3,
    configurePresets: [{ name: 'ci' }, { name: 'untested' }],
    testPresets: [{ name: 'ci', configurePreset: 'ci' }],
  };
  assert.deepEqual(commandOf({ ...shop, ...presetFile(presets) }).args, [
    ...buildWith('Unix Makefiles', '--preset=ci', '-B.'),
    ...END,
  ]);
});

test('a test preset needs the name of its configure preset, or ctest does not find it', () => {
  const configurePresets = [{ name: 'linux' }];
  for (const testPresets of [[], [{ name: 'unit', configurePreset: 'linux' }]]) {
    const presets = { version: 3, configurePresets, testPresets };
    const refusal = refusalOf({ ...shop, ...presetFile(presets) });
    assert.match(refusal, /name of its configure preset.*only (?:linux|unit)\. Add one/u);
    assert.deepEqual(linesOf(refusal), []);
  }
});

test('a generator with several configurations builds and tests the same one', () => {
  for (const [generator, configuration, expected] of [
    ['Ninja Multi-Config', undefined, 'Debug'],
    ['Visual Studio 17 2022', 'Release', 'Release'],
  ] as const) {
    const presets = {
      version: 3,
      configurePresets: [{ name: 'ci', generator }],
      testPresets: [{ name: 'ci', configurePreset: 'ci', configuration }],
    };
    assert.deepEqual(commandOf({ ...shop, ...presetFile(presets) }).args, [
      ...['-C', expected],
      ...buildWith(generator, '--preset=ci', '-B.'),
      ...['-C', expected],
      ...END,
    ]);
  }
});

test('several presets are refused with one line for each that survives a copy', () => {
  const presets = {
    version: 3,
    configurePresets: [
      { name: 'linux', generator: 'Unix Makefiles' },
      { name: 'windows', generator: 'Visual Studio 17 2022' },
    ],
    testPresets: [
      { name: 'linux', configurePreset: 'linux', filter: { include: { name: 'a|b' } } },
      { name: 'windows', configurePreset: 'windows', configuration: 'Release' },
      { name: 'device', configurePreset: 'linux' },
    ],
  };
  const refusal = refusalOf({ ...shop, ...presetFile(presets) });
  assert.deepEqual(linesOf(refusal), [
    ['ctest', ...buildWith('Ninja', '--preset=linux', '-B.'), ...END],
    [
      ...['ctest', '-C', 'Release', ...buildWith('Ninja', '--preset=windows', '-B.')],
      ...['-C', 'Release', ...END],
    ],
  ]);
  assert.match(refusal, /name of its configure preset\. Not so: device\./u);
  assert.match(refusal, /--test-environment.*--test-folder/u);
});

test('presets that cannot be read are refused', () => {
  // The file an `include` names is not tracked, or is no JSON.
  const include = { version: 4, include: ['local.json'] };
  for (const more of [{}, { 'local.json': '{' }] as readonly Files[])
    assert.match(
      refusalOf({ ...shop, ...presetFile(include), ...more }),
      /cannot read local\.json .*--test-command.*--test-reports/u,
    );
});

test('an option that switches the tests off is switched on, several are for a person', () => {
  const off = (name: string) => `option(${name} "Build them" OFF)\n`;
  const top = shop['CMakeLists.txt'];
  const { args } = commandOf({ ...shop, 'CMakeLists.txt': top + off('SHOP_BUILD_TESTS') });
  assert.deepEqual(args, [...buildWith('Unix Makefiles', '-DSHOP_BUILD_TESTS=ON'), ...END]);
  const both = { ...shop, 'CMakeLists.txt': top + off('UNIT_TESTS') + off('DEVICE_TESTS') };
  const refusal = refusalOf(both);
  assert.match(refusal, /UNIT_TESTS, DEVICE_TESTS/u);
  assert.deepEqual(linesOf(refusal), [
    ['ctest', ...buildWith('Ninja', '-DUNIT_TESTS=ON', '-DDEVICE_TESTS=ON'), ...END],
  ]);
  // On by default, about something else, or in a copy of another project.
  const others = {
    'CMakeLists.txt': `${top}option(SHOP_TESTS "Build them" ON)\n${off('SHOP_DOCS')}`,
    'external/lib/CMakeLists.txt': off('LIB_TESTS'),
  };
  const common = [...buildWith('Unix Makefiles'), ...END];
  assert.deepEqual(commandOf({ ...shop, ...others }).args, common);
});

test('Conan without a preset is refused with a line for its toolchain file', () => {
  const refusal = refusalOf({ ...shop, 'conanfile.txt': '' });
  const toolchain = '-DCMAKE_TOOLCHAIN_FILE=build/Release/generators/conan_toolchain.cmake';
  assert.deepEqual(linesOf(refusal), [
    ['ctest', ...buildWith('Ninja', toolchain, '-DCMAKE_BUILD_TYPE=Release'), ...END],
  ]);
  const presets = presetFile({
    version: 3,
    configurePresets: [{ name: 'ci' }],
    testPresets: [{ name: 'ci', configurePreset: 'ci' }],
  });
  assert.ok(commandOf({ ...shop, 'conanfile.txt': '', ...presets }));
});

test('CMake or Meson files without a test of the project give no command', () => {
  const untested: readonly Files[] = [
    { 'CMakeLists.txt': `${TOP}add_library(native native.cpp)\n` },
    { 'CMakeLists.txt': `${TOP}# add_test(NAME old COMMAND old)\n` },
    // The tests of a copied library.
    {
      'CMakeLists.txt': TOP,
      'third_party/lib/CMakeLists.txt': 'enable_testing()\n',
      'external/lib/test/lib_test.c': '',
    },
    // Python packages build their native part with Meson and test with Python.
    { 'meson.build': "project('native', 'c')\n", 'pyproject.toml': '' },
  ];
  for (const files of untested) assert.deepEqual(commands(project(files)), NOTHING);
});

test('tests that setup cannot start are refused with their place, never left out', () => {
  const NAMED = '.*--test-command.*--test-reports';
  const rows: readonly (readonly [Files, string])[] = [
    [
      { 'meson.build': "project('shop', 'c')\n", 'unit/meson.build': "test('a', a)\n" },
      `Found tests in unit/meson\\.build\\. .*Meson, Bazel or a Makefile${NAMED}`,
    ],
    [
      { 'CMakeLists.txt': TOP, 'billing/invoice_test.cpp': '' },
      `test code such as billing/invoice_test\\.cpp, .*add_test${NAMED}`,
    ],
    [
      { 'CMakeLists.txt': 'add_test(NAME part COMMAND part)\n' },
      `Found tests in CMakeLists\\.txt, .*project\\(\\)${NAMED}`,
    ],
  ];
  for (const [files, reason] of rows) assert.match(refusalOf(files), new RegExp(reason, 'u'));
});

test('a project of its own in a folder gets its own command', () => {
  const tool = { 'tools/pack/CMakeLists.txt': `${TOP}enable_testing()\nadd_subdirectory(test)\n` };
  const common = ['ctest', ...buildWith('Ninja'), ...END].join(' ');
  const one = `--test-command '${common}' --test-reports '{reports}/ctest.xml'`;
  assert.match(
    refusalOf({ ...shop, ...tool }),
    new RegExp(
      `in \\., tools/pack\\. .*${RegExp.escape(`temrax init ${one} ${one} --test-folder '.' --test-folder 'tools/pack'`)}`,
      'u',
    ),
  );
  // The project adds the folder, by its name or by a variable that may mean it.
  for (const name of ['tools/pack', '"${folder}"']) {
    const top = `${shop['CMakeLists.txt']}add_subdirectory(${name})\n`;
    assert.ok(commandOf({ ...shop, ...tool, 'CMakeLists.txt': top }));
  }
});

const saved = join(import.meta.dirname, 'fixtures', 'reports', 'cpp');

/** Judges a saved report as if the command had just written it; `null` for no report at all. */
function judged(run: string | null) {
  const { reports } = commandOf(shop);
  assert.ok(reports !== 'stdout');
  const bytes = run === null ? null : readFileSync(join(saved, `${run}.xml`));
  const sha256 = createHash('sha256')
    .update(bytes ?? '')
    .digest('hex');
  return judgeReports(
    {
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'ctest',
      refusal: null,
      problems: [],
      exit: 0,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 0 },
      expected: reports.map((place) => expectedReports(place, [])),
      reports: bytes ? [{ path: '{reports}/ctest.xml', size: bytes.length, sha256 }] : [],
    },
    junitXml,
    () => bytes,
  );
}

test('real reports: every case counts as passed, failed or skipped', () => {
  const clean = { failed: [], flaky: [], problems: [] };
  assert.deepEqual(judged('green'), { ...clean, passed: 3, skipped: 2 });
  assert.ok(judged('red').failed.includes('Invoice.Multiplies Invoice.Multiplies'));
  // A crash, a time limit and a failed fixture among cases that passed.
  const { passed, failed, skipped } = judged('kinds');
  assert.deepEqual([passed, failed.length, skipped], [5, 3, 6]);
  // Catch2 3.4 reports a skipped case as failed.
  assert.deepEqual([judged('catch2').passed, judged('catch2').failed.length], [2, 2]);
  // Known limit: a test program without a single test is one passed case.
  assert.deepEqual(judged('one-entry'), { ...clean, passed: 2, skipped: 0 });
});

test('real reports: a run that tested nothing is no proof, although CTest succeeds', () => {
  for (const run of [null, 'no-test', 'all-skipped']) {
    const { passed, problems } = judged(run);
    assert.equal(passed, 0);
    assert.equal(problems.length, 1, `${run}: ${problems.join(' ')}`);
  }
});
