// The preset for C and C++: what it answers for tracked files, and what the base decides for real
// reports of CTest 3.28.3 (`docs/technologies/cpp.md`).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { expectedReports, judgeReports } from '../src/commands/judge.ts';
import { EXIT } from '../src/outcome.ts';
import { commands, CTEST_SCRIPT } from '../src/presets/cpp.ts';
import { testOptions } from '../src/presets/cmake-options.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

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
const scriptWith = (
  generator: string | null,
  extra: readonly string[] = [],
  configure: readonly string[] = [],
  testArgs: readonly string[] = [],
) => [
  '-P',
  CTEST_SCRIPT,
  '--',
  '--build',
  '{reports}/build',
  ...(generator === null ? [] : ['--generator', generator]),
  ...extra,
  ...(configure.length > 0 ? ['--configure', ...configure] : []),
  '--test',
  ...testArgs,
  ...END,
];

test('a CMake project is built in a new folder outside the checkout and then tested', () => {
  const { environment, ...command } = commandOf(shop);
  assert.deepEqual(command, {
    name: 'ctest',
    tool: 'cmake',
    args: scriptWith('Unix Makefiles'),
    format: 'junit-xml',
    reports: [{ files: '{reports}/ctest.xml' }],
  });
  for (const name of ['CC', 'CXX', 'CMAKE_BUILD_PARALLEL_LEVEL', 'VCPKG_ROOT', 'GNUMAKEFLAGS'])
    assert.ok(environment.includes(name), name);
});

test('the only test preset gives the generator, the configuration, job limits and the choice of tests', () => {
  const presets = {
    version: 4,
    include: ['cmake/base.json'],
    configurePresets: [{ name: 'ci', inherits: 'base' }],
    buildPresets: [{ name: 'ci', configurePreset: 'ci', jobs: 1 }],
    testPresets: [
      {
        name: 'base',
        hidden: true,
        filter: { exclude: { name: '^slow', label: 'device' } },
        execution: { jobs: 1 },
      },
      {
        name: 'ci',
        configurePreset: 'ci',
        inherits: ['base'],
        configuration: 'Release',
        execution: { stopOnFailure: true },
      },
    ],
  };
  const base = { configurePresets: [{ name: 'base', hidden: true, generator: 'Ninja' }] };
  const files = { ...shop, ...presetFile(presets), 'cmake/base.json': JSON.stringify(base) };
  assert.deepEqual(
    commandOf(files).args,
    scriptWith(
      null,
      ['--config', 'Release', '--build-jobs', '1', '--test-jobs', '1'],
      ['--preset=ci'],
      ['-E', '^slow', '-LE', 'device'],
    ),
  );
});

test('a preset without a generator gets the common one', () => {
  const presets = {
    version: 3,
    configurePresets: [{ name: 'ci' }, { name: 'untested' }],
    testPresets: [{ name: 'ci', configurePreset: 'ci' }],
  };
  assert.deepEqual(
    commandOf({ ...shop, ...presetFile(presets) }).args,
    scriptWith('Unix Makefiles', [], ['--preset=ci']),
  );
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
    assert.deepEqual(
      commandOf({ ...shop, ...presetFile(presets) }).args,
      scriptWith(null, ['--config', expected], ['--preset=ci']),
    );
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

const off = (name: string) => `option(${name} "Build them" OFF)\n`;
const common = scriptWith('Unix Makefiles');

test('an option without which no test runs is switched on, several are for a person', () => {
  const tests = 'enable_testing()\nadd_subdirectory(billing)\n';
  const guards = [
    `if(SHOP_BUILD_TESTS)\n${tests}endif()\n`,
    `if(NOT SHOP_BUILD_TESTS) # no\n  return()\nendif()\n${tests}`,
    `if (IS_TOP AND (SHOP_DOCS OR SHOP_BUILD_TESTS))\n${tests}else()\nmessage("off")\nendif()\n`,
    `if(NOT SHOP_BUILD_TESTS)\nelse()\n${tests}endif()\n`,
    `enable_testing()\nif(SHOP_BUILD_TESTS)\ninclude(cmake/units.cmake)\nendif()\n`,
    `function(unit name)\nadd_test(NAME x COMMAND x)\nendfunction()\nif(SHOP_BUILD_TESTS)\nunit(a)\nendif()\n`,
  ];
  for (const guard of guards) {
    const files = {
      'CMakeLists.txt': TOP + off('SHOP_BUILD_TESTS') + guard,
      'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
      'cmake/units.cmake': 'add_test(NAME a COMMAND a)\n',
    };
    const { args } = commandOf(files);
    assert.deepEqual(args, scriptWith('Unix Makefiles', [], ['-DSHOP_BUILD_TESTS=ON']), guard);
  }
  const guarded = (name: string) => `${off(name)}if(${name})\n${tests}endif()\n`;
  const refusal = refusalOf({
    ...shop,
    'CMakeLists.txt': TOP + guarded('UNIT_TESTS') + guarded('DEVICE_TESTS'),
  });
  assert.match(refusal, /switched off by the options UNIT_TESTS, DEVICE_TESTS/u);
  assert.deepEqual(linesOf(refusal), [
    ['ctest', ...buildWith('Ninja', '-DUNIT_TESTS=ON', '-DDEVICE_TESTS=ON'), ...END],
  ]);
  // On by default, about something else, or in a copy of another project.
  const others = {
    'CMakeLists.txt': `${shop['CMakeLists.txt']}option(SHOP_TESTS "Build them" ON)\n${off('SHOP_DOCS')}`,
    'external/lib/CMakeLists.txt': off('LIB_TESTS'),
  };
  assert.deepEqual(commandOf({ ...shop, ...others }).args, common);
});

test('an option that skips tests stays off', () => {
  // The two options of nlohmann/json 3.12 and the lines that use them.
  const json: Files = {
    'CMakeLists.txt': `${TOP}option(JSON_BuildTests                     "Build the unit tests when BUILD_TESTING is enabled." \${JSON_BuildTests_INIT})
if (JSON_BuildTests AND (NOT DEFINED BUILD_TESTING OR BUILD_TESTING))
    include(CTest)
    add_subdirectory(tests)
endif()
`,
    'tests/CMakeLists.txt': `option(JSON_FastTests   "Skip expensive/slow tests." OFF)
include(test)
json_test_add_test_for(src/unit-json_pointer.cpp)
`,
    'cmake/test.cmake': `function(_json_test_add_test test_name)
    if (JSON_FastTests)
        add_test(NAME \${test_target} COMMAND \${test_target} \${DOCTEST_TEST_FILTER})
    else()
        add_test(NAME \${test_target} COMMAND \${test_target} \${DOCTEST_TEST_FILTER} --no-skip)
    endif()
endfunction()
function(json_test_add_test_for file)
    _json_test_add_test(\${file})
endfunction()
`,
  };
  assert.deepEqual(commandOf(json).args, common);
  // The same project with its tests switched off needs the one option and not the other.
  const closed = json['CMakeLists.txt']!.replace('${JSON_BuildTests_INIT}', 'OFF');
  assert.deepEqual(
    commandOf({ ...json, 'CMakeLists.txt': closed }).args,
    scriptWith('Unix Makefiles', [], ['-DJSON_BuildTests=ON']),
  );
  for (const guard of [
    'if(NOT SKIP_TESTS)\nadd_subdirectory(billing)\nendif()\n',
    'if(SKIP_TESTS)\nreturn()\nendif()\nadd_subdirectory(billing)\n',
  ])
    assert.deepEqual(
      commandOf({ ...shop, 'CMakeLists.txt': `${TOP}include(CTest)\n${off('SKIP_TESTS')}${guard}` })
        .args,
      common,
    );
});

test('an option that only adds tests beside an active suite is named with notRun, and addition options never block the main switch', () => {
  // Real-world fmtlib/fmt 12.2.1 shape: FMT_TEST is on while FMT_CUDA_TEST is off and sets a local
  // CUDA_FOUND variable inside its own if(FMT_CUDA_TEST) block in test/CMakeLists.txt.
  const fmtFiles: Files = {
    'CMakeLists.txt': `${TOP}option(FMT_TEST "Generate the test target." \${FMT_MASTER_PROJECT})
option(FMT_CUDA_TEST "Generate the cuda-test target." OFF)
if (FMT_TEST)
  enable_testing()
  add_subdirectory(test)
endif()
`,
    'test/CMakeLists.txt': `add_test(NAME base-test COMMAND base-test)
if (FMT_CUDA_TEST)
  set(CUDA_FOUND TRUE)
  if (CUDA_FOUND)
    add_subdirectory(cuda-test)
    add_test(NAME cuda-test COMMAND fmt-in-cuda-test)
  endif()
endif()
`,
    'test/cuda-test/CMakeLists.txt': 'add_test(NAME cuda-inner COMMAND cuda-inner)\n',
  };
  const fmtAnswer = commands(project(fmtFiles));
  assert.ok(typeof fmtAnswer !== 'string', String(fmtAnswer));
  assert.deepEqual(fmtAnswer.commands[0]!.args, common);
  assert.deepEqual(fmtAnswer.notRun, [
    { folder: '.', file: 'CMakeLists.txt', reason: 'leaves option FMT_CUDA_TEST off' },
  ]);

  // When tests already run, other off options (additions or unclear) do not block setup.
  const top = shop['CMakeLists.txt'] + off('GPU_TESTS');
  for (const use of [
    'if(GPU_TESTS)\nadd_test(NAME gpu COMMAND gpu)\nendif()\n',
    'set(SHOP_FLAGS ${GPU_TESTS})\n',
    'if(GPU_TESTS STREQUAL "all")\nadd_test(NAME gpu COMMAND gpu)\nendif()\n',
    'if(GPU_TESTS)\nset(FILTER "fast")\nendif()\n',
  ]) {
    const answer = commands(project({ ...shop, 'CMakeLists.txt': top + use }));
    assert.ok(typeof answer !== 'string', use);
    assert.deepEqual(answer.commands[0]!.args, common, use);
    assert.deepEqual(
      answer.notRun,
      [{ folder: '.', file: 'CMakeLists.txt', reason: 'leaves option GPU_TESTS off' }],
      use,
    );
  }

  // Addition options (CUDA, HIP, SYCL, GPU, FUZZ, BENCH) never compete with the main test switch.
  for (const addition of [
    'FMT_CUDA_TEST',
    'BUILD_HIP_TESTS',
    'ENABLE_SYCL_TESTS',
    'GPU_TESTS',
    'BUILD_FUZZ_TESTS',
    'BENCH_TESTS',
  ]) {
    const withSwitch = commands(
      project({
        ...shop,
        'CMakeLists.txt':
          TOP +
          off('SHOP_BUILD_TESTS') +
          off(addition) +
          'if(SHOP_BUILD_TESTS)\nenable_testing()\nadd_subdirectory(billing)\nendif()\n' +
          `if(${addition})\nadd_test(NAME extra COMMAND extra)\nendif()\n`,
      }),
    );
    assert.ok(typeof withSwitch !== 'string', addition);
    assert.deepEqual(
      withSwitch.commands[0]!.args,
      scriptWith('Unix Makefiles', [], ['-DSHOP_BUILD_TESTS=ON']),
      addition,
    );
    assert.deepEqual(
      withSwitch.notRun,
      [{ folder: '.', file: 'CMakeLists.txt', reason: `leaves option ${addition} off` }],
      addition,
    );
  }

  // Addition word matching respects real word borders (SPACESHIP, CHIP8, OWNERSHIP, SUPERFAST are
  // never additions), and an addition-named option that is the only switch stays the switch.
  for (const name of [
    'SPACESHIP_BUILD_TESTS',
    'CHIP8_BUILD_TESTS',
    'OWNERSHIP_TESTS',
    'SUPERFAST_BUILD_TESTS',
    'VULKAN_BUILD_TESTS',
  ]) {
    const sole = commands(
      project({
        ...shop,
        'CMakeLists.txt': `${TOP}${off(name)}if(${name})\nenable_testing()\nadd_subdirectory(billing)\nendif()\n`,
      }),
    );
    assert.ok(typeof sole !== 'string', `${name}: ${String(sole)}`);
    assert.deepEqual(
      sole.commands[0]!.args,
      scriptWith('Unix Makefiles', [], [`-D${name}=ON`]),
      name,
    );
    assert.equal(sole.notRun, undefined, name);
  }

  // An off option that reaches add_test or add_subdirectory of tests through a variable still
  // refuses, both alone and beside an unconditional smoke test.
  const viaVarBase =
    `${TOP}${off('SHOP_BUILD_TESTS')}set(BUILD_TESTING \${SHOP_BUILD_TESTS})\n` +
    'enable_testing()\nif(BUILD_TESTING)\nadd_subdirectory(billing)\nendif()\n';
  for (const [label, cmake] of [
    ['whole suite behind variable', viaVarBase],
    [
      'smoke test beside suite behind variable',
      `${viaVarBase}add_test(NAME smoke COMMAND smoke)\n`,
    ],
  ] as const) {
    const refused = refusalOf({ ...shop, 'CMakeLists.txt': cmake });
    assert.match(refused, /SHOP_BUILD_TESTS/u, label);
    assert.deepEqual(
      linesOf(refused),
      [
        ['ctest', ...buildWith('Ninja'), ...END],
        ['ctest', ...buildWith('Ninja', '-DSHOP_BUILD_TESTS=ON'), ...END],
      ],
      label,
    );
  }

  // Multi-hop indirect variable (OPT -> MID_FLAG -> RUN_SUITE -> add_subdirectory) still refuses,
  // while intermediate variables not named in test conditions need no reading.
  const multiHop = refusalOf({
    ...shop,
    'CMakeLists.txt':
      `${TOP}${off('SHOP_BUILD_TESTS')}set(MID_FLAG \${SHOP_BUILD_TESTS})\n` +
      'set(RUN_SUITE ${MID_FLAG})\nenable_testing()\nif(RUN_SUITE)\nadd_subdirectory(billing)\nendif()\n',
  });
  assert.match(multiHop, /SHOP_BUILD_TESTS/u);

  // Large projects with many folders setting variables inside an option block stay linear in
  // file readings: variables never referenced by a test or test condition are never read again.
  const folderCount = 2000;
  const subdirs = Array.from({ length: folderCount }, (_, i) => `add_subdirectory(pkg${i})`).join(
    '\n',
  );
  const bigFiles = [
    {
      path: 'CMakeLists.txt',
      text: `${TOP}${off('BIG_BUILD_TESTS')}if(BIG_BUILD_TESTS)\nenable_testing()\n${subdirs}\nendif()\n`,
    },
    ...Array.from({ length: folderCount }, (_, i) => ({
      path: `pkg${i}/CMakeLists.txt`,
      text:
        `add_test(NAME unit_${i} COMMAND unit_${i})\n` +
        `if(BIG_BUILD_TESTS)\n  set(LOCAL_FLAG_${i} ON)\nendif()\n`,
    })),
  ];
  let readings = 0;
  const bigResult = testOptions(bigFiles, bigFiles.slice(1), () => {
    readings += 1;
  });
  assert.deepEqual(bigResult, { deciding: ['BIG_BUILD_TESTS'], other: [], notRun: [] });
  assert.equal(readings, folderCount + 1);

  // Without any tests running when all off options stay off, an unclear option still refuses.
  const blocked = refusalOf({
    'CMakeLists.txt': `${TOP}${off('SHOP_TESTS')}if(SHOP_TESTS STREQUAL "all")\nadd_test(NAME a COMMAND a)\nendif()\n`,
  });
  assert.match(blocked, /options are off, and tests may depend on them: SHOP_TESTS\./u);
  assert.deepEqual(linesOf(blocked), [
    ['ctest', ...buildWith('Ninja'), ...END],
    ['ctest', ...buildWith('Ninja', '-DSHOP_TESTS=ON'), ...END],
  ]);

  // Nothing uses it, or it is about the place of a test framework.
  assert.deepEqual(commandOf({ ...shop, 'CMakeLists.txt': top }).args, common);
  const copy = {
    'test/googletest-1.13.0/CMakeLists.txt':
      off('gtest_build_tests') + 'if(gtest_build_tests)\nadd_test(NAME g COMMAND g)\nendif()\n',
  };
  assert.deepEqual(commandOf({ ...shop, ...copy }).args, common);
  const framework = `${shop['CMakeLists.txt']}${off('USE_SYSTEM_GTEST')}if(USE_SYSTEM_GTEST)\nfind_package(GTest)\nendif()\n`;
  assert.deepEqual(commandOf({ ...shop, 'CMakeLists.txt': framework }).args, common);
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

test('init writes the CMake helper script once, keeps existing commands untouched, and refuses conflicts', async (t: TestContext) => {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, shop);
  const args = ['init', '--repository', repository];
  assert.equal(await run(args, host), EXIT.passed, lines.at(-1));
  const first = JSON.parse(lines.at(-1)!);
  assert.ok(first.changed.includes(CTEST_SCRIPT));
  assert.equal(first.commands[0].tool, 'cmake');
  assert.equal(first.commands[0].args[1], CTEST_SCRIPT);
  assert.ok(existsSync(join(repository, CTEST_SCRIPT)));
  const script = readFileSync(join(repository, CTEST_SCRIPT), 'utf8');
  assert.match(
    script,
    /cmake_host_system_information\(RESULT _jobs QUERY NUMBER_OF_LOGICAL_CORES\)/u,
  );
  assert.match(script, /list\(APPEND _build_cmd --parallel "\$\{_jobs\}"\)/u);
  assert.doesNotMatch(script, /--parallel\)/u);
  assert.match(script, /string\(REPLACE ";" "\\\\;" _escaped/u);

  // Second run leaves both temrax.config.json and the helper script untouched.
  assert.equal(await run(args, host), EXIT.passed, lines.at(-1));
  assert.deepEqual(JSON.parse(lines.at(-1)!).changed, []);

  // An existing project with the earlier ctest --build-and-test command keeps it on a second init.
  const existingHost = makeHost(t);
  const legacyConfig = JSON.stringify(
    {
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'ctest',
              tool: 'ctest',
              args: [...buildWith('Unix Makefiles'), ...END],
              format: 'junit-xml',
              reports: [{ files: '{reports}/ctest.xml' }],
            },
          ],
          environment: ['CC', 'CXX'],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    },
    null,
    2,
  );
  const legacyRepo = makeRepository(existingHost.root, {
    ...shop,
    'temrax.config.json': `${legacyConfig}\n`,
  });
  assert.equal(
    await run(['init', '--repository', legacyRepo], existingHost.host),
    EXIT.passed,
    existingHost.lines.at(-1),
  );
  assert.equal(readFileSync(join(legacyRepo, 'temrax.config.json'), 'utf8'), `${legacyConfig}\n`);
  assert.ok(!existsSync(join(legacyRepo, CTEST_SCRIPT)));

  // A conflicting untracked helper script stops setup before any file is written.
  const conflictHost = makeHost(t);
  const conflictRepo = makeRepository(conflictHost.root, shop);
  mkdirSync(join(conflictRepo, '.cmake'), { recursive: true });
  writeFileSync(join(conflictRepo, CTEST_SCRIPT), '# custom script\n');
  assert.equal(await run(['init', '--repository', conflictRepo], conflictHost.host), EXIT.refused);
  assert.match(JSON.parse(conflictHost.lines.at(-1)!).message, /temrax-ctest\.cmake/u);
  assert.ok(!existsSync(join(conflictRepo, 'temrax.config.json')));
});
