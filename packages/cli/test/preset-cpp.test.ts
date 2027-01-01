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
import { cmakeScripts, commands, CTEST_SCRIPT } from '../src/presets/cpp.ts';
import { testOptions } from '../src/presets/cmake-options.ts';
import { javascriptExternalNote } from '../src/presets/javascript-project.ts';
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
/** The words of every printed line, copied from the refusal message after decoding the CLI's JSON. */
function linesOf(refusal: string) {
  const lines = refusal.match(/(?<=`)temrax init [^`]+(?=`)/gu) ?? [];
  for (const line of lines)
    assert.match(
      line,
      /^temrax init --test-command "ctest [^"]+" --test-reports "\{reports\}\/ctest\.xml"$/u,
    );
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

test('Swift in the CMake project needs Ninja unless the preset chooses a generator', () => {
  const files = (declaration: string) => ({
    'CMakeLists.txt': `${declaration}\ninclude(CTest)\nadd_test(NAME version COMMAND swift --version)\n`,
  });
  const swift = files('project(Shop VERSION 1.0 LANGUAGES C\n  Swift)');
  assert.deepEqual(commandOf(swift).args, scriptWith('Ninja'));
  assert.deepEqual(commandOf(files('project(Shop Swift)')).args, scriptWith('Ninja'));
  for (const line of [
    'project(Swift CXX)',
    'project(Shop DESCRIPTION "Swift" LANGUAGES C)',
    'project(Shop LANGUAGES C DESCRIPTION "Swift")',
    '# project(Shop Swift)\nproject(Shop C)',
  ])
    assert.deepEqual(commandOf(files(line)).args, scriptWith('Unix Makefiles'));
  const preset = (generator?: string) =>
    presetFile({
      version: 3,
      configurePresets: [{ name: 'ci', generator }],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    });
  assert.deepEqual(
    commandOf({ ...swift, ...preset() }).args,
    scriptWith('Ninja', [], ['--preset=ci']),
  );
  assert.deepEqual(
    commandOf({ ...swift, ...preset('Xcode') }).args,
    scriptWith(null, ['--config', 'Debug'], ['--preset=ci']),
  );
});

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

test('a vcpkg manifest beside a CMake preset gets the Windows install steps in its own folder', () => {
  const command = commandOf({
    ...shop,
    ...presetFile({
      version: 3,
      configurePresets: [
        {
          name: 'debug',
          generator: 'Ninja',
          cacheVariables: {
            CMAKE_TOOLCHAIN_FILE: '$env{VCPKG_ROOT}/scripts/buildsystems/vcpkg.cmake',
          },
        },
      ],
      testPresets: [{ name: 'debug', configurePreset: 'debug' }],
    }),
  });
  for (const cwd of ['.', 'native shop']) {
    const suite = { ...command, cwd };
    const manifest = cwd === '.' ? 'vcpkg.json' : cwd + '/vcpkg.json';
    const presets = cwd === '.' ? 'CMakePresets.json' : cwd + '/CMakePresets.json';
    const note = javascriptExternalNote([suite, suite], [manifest, presets], () => null) ?? '';
    assert.ok(note.includes(manifest), note);
    assert.equal(note.match(/`vcpkg install`/gu)?.length, 1);
    assert.match(note, /Visual Studio.*worktree.*dependenc/u);
    assert.match(note, /VCPKG_MANIFEST_INSTALL.*OFF/u);
    assert.ok(
      note.includes('VCPKG_INSTALLED_DIR') && note.includes('${sourceDir}/vcpkg_installed'),
    );
    for (const paths of [[presets, 'other/vcpkg.json'], [manifest]]) {
      assert.doesNotMatch(
        javascriptExternalNote([suite], paths, () => null) ?? '',
        /vcpkg install/u,
      );
    }
    assert.doesNotMatch(
      javascriptExternalNote(
        [{ ...suite, args: ['--build', '.'] }],
        [manifest, presets],
        () => null,
      ) ?? '',
      /vcpkg install/u,
    );
  }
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
  const presets = {
    version: 3,
    configurePresets: [{ name: 'linux' }],
    testPresets: [{ name: 'unit', configurePreset: 'linux' }],
  };
  const refusal = refusalOf({ ...shop, ...presetFile(presets) });
  assert.match(refusal, /name of its configure preset.*only unit\. Add one/u);
  assert.deepEqual(linesOf(refusal), []);
});

test('configure presets alone leave the plain build, unless each needs a toolchain file', () => {
  const vcpkg = { toolchainFile: '${sourceDir}/vcpkg/scripts/buildsystems/vcpkg.cmake' };
  const conan = {
    cacheVariables: { CMAKE_TOOLCHAIN_FILE: { type: 'FILEPATH', value: 'c.cmake' } },
  };
  const filesWith = (...configurePresets: readonly object[]) => ({
    ...shop,
    ...presetFile({ version: 4, configurePresets }),
  });
  const linux = { name: 'linux', cacheVariables: { CMAKE_BUILD_TYPE: 'Debug' } };
  for (const presets of [
    [linux],
    [linux, { name: 'arm', ...vcpkg }],
    [{ name: 'x', hidden: true }],
  ])
    assert.deepEqual(commandOf(filesWith(...presets)).args, common);
  // A child takes over the toolchain of a hidden parent beside variables of its own.
  const inherited = [
    { name: 'base', hidden: true, ...conan },
    { ...linux, inherits: 'base' },
  ];
  for (const presets of [[{ name: 'linux', ...vcpkg }], inherited])
    assert.match(
      refusalOf(filesWith(...presets)),
      /toolchain file that a plain build would miss: linux\. .*testPresets/u,
    );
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
  assert.match(refusal, /conan install \./u);
  assert.match(refusal, /clean checkout/u);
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

test('V1.143: publishing-only conanfile.py allows plain CMake while consumer recipes still refuse', () => {
  const publishingRecipe = [
    'from conan import ConanFile',
    'class CatchConan(ConanFile):',
    '    """',
    '    Publishing recipe only; example: def requirements(self): pass',
    '    requires = "not-a-real-dep/1.0"',
    '    """',
    '    name = "catch2"',
    '    # requires = "commented/1.0"',
    '    requires = ()',
    '    build_requires = []',
    '    tool_requires = None',
    '    test_requires = (',
    '    )',
    '    def package_info(self):',
    '        self.cpp_info.components["main"].requires = ["base"]',
  ].join('\n');
  assert.deepEqual(commandOf({ ...shop, 'conanfile.py': publishingRecipe }).args, common);

  const consumerRecipes: readonly (readonly [string, Files])[] = [
    [
      'string requires attribute',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    requires = "fmt/10.2.1"\n',
      },
    ],
    [
      'type-annotated tuple requires attribute (READING-630)',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    requires: tuple = ("fmt/10.2.1",)\n',
      },
    ],
    [
      'type-annotated str tool_requires attribute (READING-630)',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    tool_requires: str = "cmake/3.27.0"\n',
      },
    ],
    [
      'multiline list requires attribute',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    requires = [\n        "fmt/10.2.1",\n    ]\n',
      },
    ],
    [
      'tool_requires attribute',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    tool_requires = "cmake/3.28.1"\n',
      },
    ],
    [
      'test_requires attribute',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    test_requires = "gtest/1.14.0"\n',
      },
    ],
    [
      'python_requires attribute',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    python_requires = "base/1.0"\n',
      },
    ],
    [
      'def requirements method',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    def requirements(self):\n        self.requires("fmt/10.2.1")\n',
      },
    ],
    [
      'def requirements method delegating to helper',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    def requirements(self):\n        add_deps(self)\n',
      },
    ],
    [
      'def build_requirements method',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    def build_requirements(self):\n        self.tool_requires("ninja/1.11.1")\n',
      },
    ],
    [
      'dynamic self.requires call',
      {
        ...shop,
        'conanfile.py':
          'from conan import ConanFile\nclass App(ConanFile):\n    def configure(self):\n        self.requires("fmt/10.2.1")\n',
      },
    ],
    [
      'non-ConanFile base class fails closed',
      {
        ...shop,
        'conanfile.py': 'class App(CustomBase):\n    name = "app"\n',
      },
    ],
    [
      'empty conanfile.py fails closed',
      {
        ...shop,
        'conanfile.py': '   \n',
      },
    ],
    [
      'CMakeLists directly includes conanbuildinfo.cmake',
      {
        ...shop,
        'CMakeLists.txt': `${shop['CMakeLists.txt']}include(conanbuildinfo.cmake)\nconan_basic_setup()\n`,
        'conanfile.py': publishingRecipe,
      },
    ],
  ];
  for (const [label, files] of consumerRecipes) {
    assert.match(refusalOf(files), /gets its libraries from Conan/u, label);
  }
});

test('V1.143: cmake_dependent_option turns on parent switch (Catch2 shape) and names off dependent sub-suites', () => {
  const catch2Shape: Files = {
    'CMakeLists.txt': [
      'cmake_minimum_required(VERSION 3.16)',
      'project(Catch2 LANGUAGES CXX)',
      'option(CATCH_DEVELOPMENT_BUILD "Build tests, enable warnings" OFF)',
      'include(CMakeDependentOption)',
      'cmake_dependent_option(CATCH_BUILD_TESTING "Build SelfTest" ON "CATCH_DEVELOPMENT_BUILD" OFF)',
      'cmake_dependent_option(CATCH_BUILD_EXTRA_TESTS "Build extra tests" OFF "CATCH_DEVELOPMENT_BUILD" OFF)',
      'if(CATCH_DEVELOPMENT_BUILD)',
      '  include(CTest)',
      'endif()',
      'if(BUILD_TESTING AND CATCH_BUILD_TESTING AND NOT_SUBPROJECT)',
      '  add_subdirectory(tests)',
      'endif()',
      'if(CATCH_BUILD_EXTRA_TESTS)',
      '  add_subdirectory(tests/ExtraTests)',
      'endif()',
    ].join('\n'),
    'tests/CMakeLists.txt': 'add_test(NAME SelfTest COMMAND SelfTest)\n',
    'tests/ExtraTests/CMakeLists.txt': 'add_test(NAME ExtraTest COMMAND ExtraTest)\n',
    'extras/ParseAndAddCatchTests.cmake': [
      'option(PARSE_CATCH_TESTS_NO_HIDDEN_TESTS "Exclude hidden tests" OFF)',
      'function(ParseAndAddCatchTests_ParseFile)',
      '  if(PARSE_CATCH_TESTS_NO_HIDDEN_TESTS)',
      '    message("skip")',
      '  else()',
      '    set(CTestName "unit")',
      '    add_test(NAME "${CTestName}" COMMAND SelfTest)',
      '  endif()',
      'endfunction()',
    ].join('\n'),
    'conanfile.py':
      'from conan import ConanFile\nclass CatchConan(ConanFile):\n    name = "catch2"\n',
  };
  const answer = commands(project(catch2Shape));
  assert.ok(typeof answer !== 'string', String(answer));
  assert.deepEqual(
    answer.commands[0]!.args,
    scriptWith('Unix Makefiles', [], ['-DCATCH_DEVELOPMENT_BUILD=ON']),
  );
  assert.deepEqual(answer.notRun, [
    {
      folder: '.',
      file: 'CMakeLists.txt',
      reason: 'leaves option CATCH_BUILD_EXTRA_TESTS off',
    },
  ]);

  // Refusal twin: when a `.cmake` helper IS included (directly or through a variable include),
  // its off test options remain in scope and refuse when they reach tests indirectly.
  const helperModule = [
    'option(HELPER_EXTRA_TESTS "Build helper tests" OFF)',
    'set(RUN_HELPER ${HELPER_EXTRA_TESTS})',
    'if(RUN_HELPER)',
    '  add_test(NAME helper COMMAND helper)',
    'endif()',
  ].join('\n');
  for (const [label, includeLine] of [
    ['direct include', 'include(extras/HelperTests.cmake)'],
    ['dynamic include fails closed', 'include(${EXTRA_HELPER_MODULE})'],
  ] as const) {
    assert.match(
      refusalOf({
        ...shop,
        'CMakeLists.txt': `${shop['CMakeLists.txt']}${includeLine}\n`,
        'extras/HelperTests.cmake': helperModule,
      }),
      /HELPER_EXTRA_TESTS/u,
      label,
    );
  }

  // READING-630 Should 1: an unreached `.cmake` file whose option IS referenced by a reachable
  // CMakeLists.txt (for example loaded via an initial cache or wrapper) stays in scope.
  const unreachedButNamed = commands(
    project({
      'CMakeLists.txt': `${TOP}if(SHOP_BUILD_TESTS)\n  enable_testing()\n  add_subdirectory(billing)\nendif()\n`,
      'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
      'cmake/Options.cmake': off('SHOP_BUILD_TESTS'),
    }),
  );
  assert.ok(typeof unreachedButNamed !== 'string', String(unreachedButNamed));
  assert.deepEqual(
    unreachedButNamed.commands[0]!.args,
    scriptWith('Unix Makefiles', [], ['-DSHOP_BUILD_TESTS=ON']),
  );

  // Refusal twin: parent option with only an OFF dependent test sub-option still refuses
  // (turning on DEV_EXTRA_TESTS without DEV_BUILD would still evaluate to OFF in CMake).
  const onlyOffSub: Files = {
    'CMakeLists.txt': [
      TOP,
      'option(DEV_BUILD "Dev mode" OFF)',
      'cmake_dependent_option(DEV_EXTRA_TESTS "Extra tests" OFF "DEV_BUILD" OFF)',
      'enable_testing()',
      'if(DEV_EXTRA_TESTS)',
      '  add_subdirectory(billing)',
      'endif()',
    ].join('\n'),
    'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
  };
  assert.match(refusalOf(onlyOffSub), /DEV_EXTRA_TESTS/u);

  // Refusal twin: indirect variable derived from a dependent test option still refuses.
  const indirectDep: Files = {
    'CMakeLists.txt': [
      TOP,
      'option(DEV_BUILD "Dev mode" OFF)',
      'cmake_dependent_option(DEV_BUILD_TESTS "Build tests" ON "DEV_BUILD" OFF)',
      'set(RUN_SUITE ${DEV_BUILD_TESTS})',
      'enable_testing()',
      'if(RUN_SUITE)',
      '  add_subdirectory(billing)',
      'endif()',
    ].join('\n'),
    'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
  };
  assert.match(refusalOf(indirectDep), /DEV_BUILD/u);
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
      { 'meson.build': "project('shop', 'c')\n", 'billing/invoice_test.c': '' },
      `test code such as billing/invoice_test\\.c, but no meson\\.build registers${NAMED}`,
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

const pack = {
  'tools/pack/CMakeLists.txt': `${TOP}${off('PACK_BUILD_TESTS')}if(PACK_BUILD_TESTS)\nenable_testing()\nadd_subdirectory(test)\nendif()\n`,
  'tools/pack/test/CMakeLists.txt': 'add_test(NAME pack COMMAND pack)\n',
};

test('a CMake project of its own beside larger tests at the root is named and stops nothing', () => {
  const answer = commands(project({ ...shop, ...pack }));
  assert.ok(typeof answer !== 'string', String(answer));
  // Its options are no choice of the main build.
  assert.deepEqual(
    answer.commands.map(({ args }) => args),
    [common],
  );
  assert.deepEqual(answer.notRun, [
    {
      folder: 'tools/pack',
      file: 'tools/pack/CMakeLists.txt',
      reason:
        'is a CMake project of its own that no CMakeLists.txt above adds with add_subdirectory',
    },
  ]);
  // The project adds the folder, by its name or by a variable that may mean it.
  for (const name of ['tools/pack', '"${folder}"']) {
    const top = `${shop['CMakeLists.txt']}add_subdirectory(${name})\n`;
    const added = commands(project({ ...shop, ...pack, 'CMakeLists.txt': top }));
    assert.ok(typeof added !== 'string', String(added));
    assert.ok(!added.notRun?.some(({ reason }) => reason.includes('of its own')));
  }
});

test('a CMake folder with a space stays whole and an unsuitable one has no partial setup line', () => {
  const refusal = (folder: string) =>
    refusalOf({
      ...shop,
      [folder + '/CMakeLists.txt']: TOP + 'enable_testing()\nadd_test(NAME a COMMAND a)\n',
      [folder + '/a_test.cpp']: '',
      [folder + '/b_test.cpp']: '',
    });
  assert.match(
    refusal('my tools'),
    /temrax init --test-command "ctest [^"]+".*--test-folder "my tools"/u,
  );
  for (const name of ['app$tools', '-app', 'build%tools']) {
    assert.ok(refusal(name).includes(name));
    assert.doesNotMatch(refusal(name), /temrax init/u);
  }
});

test('CMake projects with more tests than the root each get a printed command', () => {
  const plain = ['ctest', ...buildWith('Ninja'), ...END].join(' ');
  const one = `--test-command "${plain}" --test-reports "{reports}/ctest.xml"`;
  assert.match(
    refusalOf({ ...shop, ...pack, 'tools/pack/test/pack_test.cpp': '' }),
    new RegExp(
      `in \\., tools/pack\\. .*${RegExp.escape(`temrax init ${one} ${one} --test-folder . --test-folder tools/pack`)}`,
      'u',
    ),
  );
});

test('tests of Meson, Bazel and gyp are refused by their own name and what a person gives', () => {
  const meson = { 'meson.build': "project('shop', 'c')\n", 'unit/meson.build': "test('a', a)\n" };
  const bazel = {
    'MODULE.bazel': '',
    'billing/BUILD': 'load("x")\n\nshop_cc_test(\n  name = "a",\n)\n',
  };
  const gyp = {
    'shop.gyp': '',
    'test/unit/invoice_test.cc': '',
    'deps/zlib/CMakeLists.txt': 'add_test(a a)',
  };
  for (const [files, tool, place, folder, reports] of [
    [
      meson,
      'Meson',
      'unit/meson.build',
      '{reports}/build',
      '{reports}/build/meson-logs/testlog.junit.xml',
    ],
    [
      { ...meson, 'CMakeLists.txt': TOP },
      'Meson',
      'unit/meson.build',
      '{reports}/build',
      '{reports}/build/meson-logs/testlog.junit.xml',
    ],
    [bazel, 'Bazel', 'billing/BUILD', '{reports}', '{reports}/**/*.xml'],
    [{ ...bazel, WORKSPACE: '' }, 'Bazel', 'billing/BUILD', '{reports}', '{reports}/**/*.xml'],
    [gyp, 'gyp', 'test/unit/invoice_test.cc', null, null],
  ] as const) {
    const refusal = refusalOf(files);
    assert.ok(
      refusal.startsWith(`Found tests in ${place}. The project builds them with ${tool},`),
      refusal,
    );
    if (tool === 'Meson') {
      assert.match(refusal, /On Linux or macOS, commit an executable test\.sh/u);
      assert.match(refusal, /build folder.*project.*\.gitignore.*Meson/u);
      assert.ok(
        refusal.includes(
          'On native Windows, commit test.cmd containing `meson setup "%~1" && meson test -C "%~1"`',
        ),
      );
      assert.match(refusal, /replace \.\/test\.sh with \.\/test\.cmd/u);
      assert.match(refusal, /development libraries/u);
      assert.ok(refusal.includes('`meson setup "$1" && meson test -C "$1"`'));
    } else assert.doesNotMatch(refusal, /meson setup/u);
    if (folder === null) assert.match(refusal, /--test-command.*--test-reports/u);
    else
      assert.deepEqual(commandWords(/(?<=`)temrax init [^`]+(?=`)/u.exec(refusal)![0]), [
        ...['temrax', 'init', '--test-command', `./test.sh ${folder}`, '--test-reports', reports],
      ]);
  }
});

test('a Bazel or gyp file at the root hides no CMake project below it', () => {
  const below = (files: Files, folder: string): Files =>
    Object.fromEntries(Object.entries(files).map(([path, text]) => [`${folder}/${path}`, text]));
  const cpp = below({ ...shop, ...pack }, 'cpp');
  const roots: readonly Files[] = [
    { 'MODULE.bazel': '', 'java/BUILD': 'java_test(name = "a")\n' },
    { 'binding.gyp': '', 'test/addon/addon_test.cc': '' },
  ];
  for (const root of roots) {
    const answer = commands(project({ ...root, ...cpp }));
    assert.ok(typeof answer !== 'string', String(answer));
    assert.deepEqual(
      answer.commands.map(({ cwd, args }) => [cwd, args]),
      [['cpp', common]],
    );
    assert.deepEqual(
      answer.notRun?.map((part) => [part.folder, part.file]),
      [['cpp/tools/pack', 'cpp/tools/pack/CMakeLists.txt']],
    );
    // The rest of the repository is for the other presets.
    assert.deepEqual(commands(project(root)), NOTHING);
    // Samples count only when the tests of a library of headers are all there is.
    assert.deepEqual(commands(project({ ...root, ...below(shop, 'examples/shop') })), NOTHING);
    const headers = commands(
      project({ ...root, ...below(shop, 'test'), 'test/billing/CMakeLists.txt': '' }),
    );
    assert.deepEqual(headers, NOTHING);
  }
  const single = { 'MODULE.bazel': '', 'test/CMakeLists.txt': `${TOP}enable_testing()\n` };
  assert.equal(commandOf(single).cwd, 'test');
  assert.match(
    refusalOf({ 'MODULE.bazel': '', 'cpp/CMakeLists.txt': TOP, 'cpp/a_test.cpp': '' }),
    /^In "cpp": Found test code such as a_test\.cpp/u,
  );
});

test('of a Bazel build and a CMake project below it the one with more tests counts', () => {
  const bazel = {
    WORKSPACE: '',
    'core/BUILD.bazel': 'cc_test(name = "a")\n',
    'core/a_test.cc': '',
  };
  const lite = { 'lite/CMakeLists.txt': `${TOP}add_test(a a)\n`, 'lite/b_test.cc': '' };
  const answer = commands(project({ ...bazel, ...lite }));
  assert.ok(typeof answer !== 'string', String(answer));
  assert.deepEqual(
    answer.commands.map(({ cwd }) => cwd),
    ['lite'],
  );
  assert.deepEqual(answer.notRun, [
    {
      folder: '.',
      file: 'core/BUILD.bazel',
      reason: 'registers tests with Bazel, which Temrax does not set up',
    },
  ]);
  assert.match(refusalOf({ ...bazel, ...lite, 'core/c_test.cc': '' }), /builds them with Bazel/u);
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
  assert.ok(
    script.includes(
      'if(CMAKE_HOST_WIN32)\n  set(_build_env "${CMAKE_COMMAND}" -E env MSBUILDDISABLENODEREUSE=1)\nendif()',
    ),
  );
  assert.ok(script.includes('COMMAND ${_build_env} "${CMAKE_COMMAND}" -S .'));
  assert.ok(script.includes('set(_build_cmd ${_build_env} "${CMAKE_COMMAND}" --build'));
  assert.ok(
    script.includes('execute_process(COMMAND ${_test_prefix} ${_test_args} RESULT_VARIABLE _rc)'),
  );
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

test('V1.148: CMake projects expecting undefined external path variables refuse cleanly while defined or guarded paths pass', () => {
  // react-native Fantom shape: Deps.cmake normalizes caller-supplied paths in-place and passes
  // them to add_subdirectory with an explicit binary_dir.
  const fantomShape: Files = {
    'CMakeLists.txt': [
      'cmake_minimum_required(VERSION 3.22)',
      'project(fantom_tester)',
      'list(APPEND CMAKE_MODULE_PATH "${CMAKE_CURRENT_SOURCE_DIR}/cmake/modules/")',
      'include(Deps)',
      'add_subdirectory(${FANTOM_CODEGEN_DIR} codegen)',
      'add_react_common_subdir(callinvoker)',
      'add_subdirectory(react-common-tests)',
    ].join('\n'),
    'cmake/modules/Deps.cmake': [
      'file(TO_CMAKE_PATH "${REACT_COMMON_DIR}" REACT_COMMON_DIR)',
      'file(TO_CMAKE_PATH "${FANTOM_CODEGEN_DIR}" FANTOM_CODEGEN_DIR)',
      'function(add_react_common_subdir relative_path)',
      '  add_subdirectory(${REACT_COMMON_DIR}/${relative_path} ReactCommon/${relative_path})',
      'endfunction()',
    ].join('\n'),
    'react-common-tests/CMakeLists.txt': 'enable_testing()\ngtest_discover_tests(common_test)\n',
  };
  const refused = refusalOf(fantomShape);
  assert.match(refused, /expects external paths.*FANTOM_CODEGEN_DIR, REACT_COMMON_DIR/u);
  assert.deepEqual(linesOf(refused), [
    [
      'ctest',
      ...buildWith(
        'Ninja',
        '-DFANTOM_CODEGEN_DIR=/path/to/fantom_codegen_dir',
        '-DREACT_COMMON_DIR=/path/to/react_common_dir',
      ),
      ...END,
    ],
  ]);

  // Explicit FATAL_ERROR guard on an undefined external variable also refuses, including when
  // declared as an empty CACHE PATH or explicitly unset before the guard (Codex 2 finding 2).
  for (const [label, decl] of [
    ['undefined', ''],
    ['empty CACHE PATH', 'set(EXTERNAL_SDK_DIR "" CACHE PATH "outer build path")\n'],
    ['unset before guard', 'set(EXTERNAL_SDK_DIR "temp")\nunset(EXTERNAL_SDK_DIR)\n'],
  ] as const) {
    const fatalGuard = refusalOf({
      ...shop,
      'CMakeLists.txt': `${shop['CMakeLists.txt']}${decl}if(NOT EXTERNAL_SDK_DIR)\n  message(FATAL_ERROR "need EXTERNAL_SDK_DIR")\nendif()\n`,
    });
    assert.match(fatalGuard, /EXTERNAL_SDK_DIR/u, label);
  }
  const populatedCache = commandOf({
    ...shop,
    'CMakeLists.txt': `${shop['CMakeLists.txt']}set(EXTERNAL_SDK_DIR "\${CMAKE_CURRENT_SOURCE_DIR}/sdk" CACHE PATH "local default")\nif(NOT EXTERNAL_SDK_DIR)\n  message(FATAL_ERROR "need EXTERNAL_SDK_DIR")\nendif()\nadd_subdirectory(\${EXTERNAL_SDK_DIR} ext_bin)\n`,
  });
  assert.deepEqual(populatedCache.args, common);

  // Pure add_subdirectory with explicit binary_dir (without file(TO_CMAKE_PATH)) refuses.
  const subdirOnly = refusalOf({
    ...shop,
    'CMakeLists.txt': `${shop['CMakeLists.txt']}add_subdirectory(\${EXT_SUBDIR} ext_bin)\n`,
  });
  assert.match(subdirOnly, /EXT_SUBDIR/u);

  // Pure in-place TO_CMAKE_PATH normalization used by include_directories refuses.
  const normOnly = refusalOf({
    ...shop,
    'CMakeLists.txt': `${shop['CMakeLists.txt']}file(TO_CMAKE_PATH "\${NORM_SDK_DIR}" NORM_SDK_DIR)\ninclude_directories(\${NORM_SDK_DIR}/include)\n`,
  });
  assert.match(normOnly, /NORM_SDK_DIR/u);

  // Valid counterparts: locally defined variable OR guarded optional external path passes cleanly.
  const definedLocal = commandOf({
    ...shop,
    'CMakeLists.txt': `${shop['CMakeLists.txt']}set(EXTRA_DIR "\${CMAKE_CURRENT_SOURCE_DIR}/extra")\nadd_subdirectory(\${EXTRA_DIR} extra_bin)\n`,
  });
  assert.deepEqual(definedLocal.args, common);

  const guardedOptional = commandOf({
    ...shop,
    'CMakeLists.txt': `${shop['CMakeLists.txt']}if(DEFINED OPT_EXT_DIR)\n  add_subdirectory(\${OPT_EXT_DIR} opt_bin)\nendif()\n`,
  });
  assert.deepEqual(guardedOptional.args, common);

  // Optional backend subdirectories behind if(...) (llama.cpp GGML_SYCL / KLEIDIAI shape) never
  // falsely refuse the default build.
  const optionalBackend = commandOf({
    ...shop,
    'CMakeLists.txt':
      `${shop['CMakeLists.txt']}option(GGML_SYCL "SYCL backend" OFF)\nif(GGML_SYCL)\n  add_subdirectory(ggml-sycl)\nendif()\n` +
      'if(GGML_CPU_KLEIDIAI)\n  add_subdirectory(${KLEIDIAI_SRC} kleidiai)\nendif()\n',
    'ggml-sycl/CMakeLists.txt':
      'if(NOT DEFINED DNNL_GPU_VENDOR)\n  message(FATAL_ERROR "missing DNNL_GPU_VENDOR")\nendif()\n',
  });
  assert.deepEqual(optionalBackend.args, common);
});

test('V1.159: cmake_dependent_option with compound top-level condition enables tests (yaml-cpp shape) and refuses blocked or ambiguous twins', () => {
  // jbeder/yaml-cpp shape: YAML_CPP_MAIN_PROJECT defaults OFF, turns ON at top level, and
  // cmake_dependent_option gates YAML_CPP_BUILD_TESTS on "BUILD_TESTING;YAML_CPP_MAIN_PROJECT".
  const yamlCppShape: Files = {
    'CMakeLists.txt': [
      'cmake_minimum_required(VERSION 3.15)',
      'project(YAML_CPP LANGUAGES CXX)',
      'set(YAML_CPP_MAIN_PROJECT OFF)',
      'if(CMAKE_SOURCE_DIR STREQUAL PROJECT_SOURCE_DIR)',
      '  set(YAML_CPP_MAIN_PROJECT ON)',
      'endif()',
      'include(CMakeDependentOption)',
      'include(CTest)',
      'cmake_dependent_option(YAML_CPP_BUILD_TESTS "Enable yaml-cpp tests" OFF "BUILD_TESTING;YAML_CPP_MAIN_PROJECT" OFF)',
      'if(YAML_CPP_BUILD_TESTS)',
      '  add_subdirectory(test)',
      'endif()',
    ].join('\n'),
    'test/CMakeLists.txt': 'add_test(NAME yaml_test COMMAND yaml_test)\n',
  };
  const answer = commands(project(yamlCppShape));
  assert.ok(typeof answer !== 'string', String(answer));
  assert.deepEqual(
    answer.commands.map(({ args }) => args),
    [scriptWith('Unix Makefiles', [], ['-DYAML_CPP_BUILD_TESTS=ON'])],
  );
  assert.equal(answer.notRun, undefined);

  // Negated OFF option in compound condition (`NOT APP_MINIMAL;BUILD_TESTING`) stays enabled.
  const negatedOffOption: Files = {
    'CMakeLists.txt': [
      TOP,
      'option(APP_MINIMAL "Minimal build" OFF)',
      'include(CMakeDependentOption)',
      'include(CTest)',
      'cmake_dependent_option(APP_BUILD_TESTS "Build tests" OFF "NOT APP_MINIMAL;BUILD_TESTING" OFF)',
      'if(APP_BUILD_TESTS)',
      '  add_subdirectory(billing)',
      'endif()',
    ].join('\n'),
    'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
  };
  assert.deepEqual(
    commandOf(negatedOffOption).args,
    scriptWith('Unix Makefiles', [], ['-DAPP_BUILD_TESTS=ON']),
  );

  // Refusal twin 1: compound condition containing an OFF option cannot be enabled by the dependent switch alone.
  const blockedByOffOpt: Files = {
    'CMakeLists.txt': [
      TOP,
      'option(DEV_MODE "Developer mode" OFF)',
      'include(CMakeDependentOption)',
      'include(CTest)',
      'cmake_dependent_option(APP_BUILD_TESTS "Build tests" OFF "DEV_MODE;BUILD_TESTING" OFF)',
      'if(APP_BUILD_TESTS)',
      '  add_subdirectory(billing)',
      'endif()',
    ].join('\n'),
    'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
  };
  assert.match(refusalOf(blockedByOffOpt), /APP_BUILD_TESTS/u);

  // Refusal twin 2: compound condition referencing a variable that is only ever set OFF,
  // or combining it / literal OFF with AND / OR / NOT ON, still refuses.
  for (const [label, cond] of [
    ['bare always-false var', 'BUILD_TESTING;CAN_RUN_TESTS'],
    ['always-false var AND', 'BUILD_TESTING;CAN_RUN_TESTS AND BUILD_TESTING'],
    ['literal OFF AND', 'BUILD_TESTING;OFF AND BUILD_TESTING'],
    ['OR of two false terms', 'BUILD_TESTING;(CAN_RUN_TESTS OR OFF)'],
    ['NOT literal ON', 'BUILD_TESTING;NOT ON'],
    ['double-negated always-false var', 'BUILD_TESTING;NOT (NOT CAN_RUN_TESTS)'],
    ['left-to-right OR then AND OFF', 'BUILD_TESTING;ON OR ON AND OFF'],
    ['explicit parenthesized OR then AND OFF', 'BUILD_TESTING;(ON OR ON) AND OFF'],
  ] as const) {
    const alwaysFalseVar: Files = {
      'CMakeLists.txt': [
        TOP,
        'set(CAN_RUN_TESTS OFF)',
        'include(CMakeDependentOption)',
        'include(CTest)',
        `cmake_dependent_option(APP_BUILD_TESTS "Build tests" OFF "${cond}" OFF)`,
        'if(APP_BUILD_TESTS)',
        '  add_subdirectory(billing)',
        'endif()',
      ].join('\n'),
      'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
    };
    assert.match(refusalOf(alwaysFalseVar), /APP_BUILD_TESTS/u, label);
  }

  // Positive counterparts: NOT of an always-false var, OR with a live var, parenthesized OR over AND, and comparison predicates stay enabled.
  for (const [label, cond] of [
    ['NOT always-false var', 'BUILD_TESTING;NOT CAN_RUN_TESTS'],
    ['OR with live var', 'BUILD_TESTING;(CAN_RUN_TESTS OR BUILD_TESTING)'],
    ['parenthesized OR over AND OFF', 'BUILD_TESTING;ON OR (ON AND OFF)'],
    ['left-to-right AND OFF then OR ON', 'BUILD_TESTING;OFF AND OFF OR ON'],
    ['comparison predicate', 'BUILD_TESTING;CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR'],
  ] as const) {
    const positiveCompound: Files = {
      'CMakeLists.txt': [
        TOP,
        'set(CAN_RUN_TESTS OFF)',
        'include(CMakeDependentOption)',
        'include(CTest)',
        `cmake_dependent_option(APP_BUILD_TESTS "Build tests" OFF "${cond}" OFF)`,
        'if(APP_BUILD_TESTS)',
        '  add_subdirectory(billing)',
        'endif()',
      ].join('\n'),
      'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
    };
    assert.deepEqual(
      commandOf(positiveCompound).args,
      scriptWith('Unix Makefiles', [], ['-DAPP_BUILD_TESTS=ON']),
      label,
    );
  }

  // Refusal twin 3: two independent compound cmake_dependent_option test switches refuse instead of guessing.
  const twoCompound: Files = {
    'CMakeLists.txt': [
      TOP,
      'include(CMakeDependentOption)',
      'include(CTest)',
      'cmake_dependent_option(APP_UNIT_TESTS "Unit tests" OFF "BUILD_TESTING;PROJECT_IS_TOP_LEVEL" OFF)',
      'cmake_dependent_option(APP_INT_TESTS "Integration tests" OFF "BUILD_TESTING;PROJECT_IS_TOP_LEVEL" OFF)',
      'if(APP_UNIT_TESTS)',
      '  add_subdirectory(billing)',
      'endif()',
      'if(APP_INT_TESTS)',
      '  add_subdirectory(extra)',
      'endif()',
    ].join('\n'),
    'billing/CMakeLists.txt': shop['billing/CMakeLists.txt'],
    'extra/CMakeLists.txt': 'add_test(NAME extra COMMAND extra)\n',
  };
  assert.match(refusalOf(twoCompound), /APP_UNIT_TESTS.*APP_INT_TESTS/u);

  // Non-blocking counterpart: a compound-condition addition option beside an already-running suite stays in notRun.
  const withFuzzAddition: Files = {
    'CMakeLists.txt': [
      ...yamlCppShape['CMakeLists.txt']!.split('\n'),
      'cmake_dependent_option(YAML_CPP_FUZZ_TESTS "Enable fuzz tests" OFF "BUILD_TESTING;YAML_CPP_MAIN_PROJECT" OFF)',
      'if(YAML_CPP_FUZZ_TESTS)',
      '  add_subdirectory(fuzz)',
      'endif()',
    ].join('\n'),
    'test/CMakeLists.txt': 'add_test(NAME yaml_test COMMAND yaml_test)\n',
    'fuzz/CMakeLists.txt': 'add_test(NAME yaml_fuzz COMMAND yaml_fuzz)\n',
  };
  const withFuzz = commands(project(withFuzzAddition));
  assert.ok(typeof withFuzz !== 'string', String(withFuzz));
  assert.deepEqual(
    withFuzz.commands.map(({ args }) => args),
    [scriptWith('Unix Makefiles', [], ['-DYAML_CPP_BUILD_TESTS=ON'])],
  );
  assert.deepEqual(withFuzz.notRun, [
    { folder: '.', file: 'CMakeLists.txt', reason: 'leaves option YAML_CPP_FUZZ_TESTS off' },
  ]);
});

test('V1.175: Conan refusal includes --build=missing and deciding off-by-default CMake test options', () => {
  const toolchain = '-DCMAKE_TOOLCHAIN_FILE=build/Release/generators/conan_toolchain.cmake';
  // Valid counterpart without off-by-default test options: keeps --build=missing and no extra -D.
  const plainConan = refusalOf({ ...shop, 'conanfile.txt': '' });
  assert.match(plainConan, /`conan install \. -s build_type=Release --build=missing`/u);
  assert.deepEqual(linesOf(plainConan), [
    ['ctest', ...buildWith('Ninja', toolchain, '-DCMAKE_BUILD_TYPE=Release'), ...END],
  ]);

  // OpenFX shape: Conan recipe plus tests gated behind an off-by-default option in a subdirectory.
  const openfxShape: Files = {
    'CMakeLists.txt': `${TOP}enable_testing()\nadd_subdirectory(contrib/colour)\n`,
    'contrib/colour/CMakeLists.txt': [
      'option(OFX_BUILD_COLOUR_TESTS "Build colour tests" OFF)',
      'if(OFX_BUILD_COLOUR_TESTS)',
      '  add_test(NAME colour_convert COMMAND colour_test)',
      'endif()',
    ].join('\n'),
    'conanfile.py': [
      'from conan import ConanFile',
      'class OpenFX(ConanFile):',
      '    def requirements(self):',
      '        self.requires("expat/2.7.1")',
    ].join('\n'),
  };
  const openfxRefusal = refusalOf(openfxShape);
  assert.match(openfxRefusal, /`conan install \. -s build_type=Release --build=missing`/u);
  assert.deepEqual(linesOf(openfxRefusal), [
    [
      'ctest',
      ...buildWith('Ninja', toolchain, '-DCMAKE_BUILD_TYPE=Release', '-DOFX_BUILD_COLOUR_TESTS=ON'),
      ...END,
    ],
  ]);
});

test('generated CTest helper script links to the full Temrax documentation URL', () => {
  const answer = commands({
    paths: ['CMakeLists.txt', 'tests/math_test.cpp'],
    read: (p) =>
      p === 'CMakeLists.txt'
        ? `${TOP}enable_testing()\nadd_test(NAME math COMMAND math_test)\n`
        : null,
  });
  assert.equal(typeof answer, 'object');
  if (typeof answer === 'string') return;
  const script =
    cmakeScripts(answer.commands).find((file) => file.name.endsWith('temrax-ctest.cmake'))?.text ??
    '';
  assert.match(
    script,
    /https:\/\/github\.com\/temrax\/temrax\/blob\/main\/docs\/technologies\/cpp\.md/u,
  );
  assert.doesNotMatch(script, /\(docs\/technologies\/cpp\.md\)/u);
});

test('V1.362: CMake test preset filter is named in notRun, and an unfiltered preset stays quiet', () => {
  const withFilter = commands(
    project({
      ...shop,
      ...presetFile({
        version: 3,
        configurePresets: [{ name: 'default' }],
        testPresets: [
          {
            name: 'default',
            configurePreset: 'default',
            filter: { exclude: { label: 'slow' } },
          },
        ],
      }),
      'extra_tests/CMakeLists.txt':
        'cmake_minimum_required(VERSION 3.21)\nproject(extra CXX)\ninclude(CTest)\nadd_test(NAME extra COMMAND extra_test)\n',
    }),
  );
  assert.ok(typeof withFilter !== 'string', String(withFilter));
  assert.deepEqual(withFilter.notRun, [
    {
      folder: '.',
      file: 'CMakePresets.json',
      reason: 'filters tests through CMake test preset "default" (-LE slow)',
    },
    {
      folder: 'extra_tests',
      file: 'extra_tests/CMakeLists.txt',
      reason:
        'is a CMake project of its own that no CMakeLists.txt above adds with add_subdirectory',
    },
  ]);

  const withIncludeFilter = commands(
    project({
      ...shop,
      ...presetFile({
        version: 3,
        configurePresets: [{ name: 'unit' }],
        testPresets: [
          {
            name: 'unit',
            configurePreset: 'unit',
            filter: { include: { name: '^unit_' } },
          },
        ],
      }),
    }),
  );
  assert.ok(typeof withIncludeFilter !== 'string', String(withIncludeFilter));
  assert.deepEqual(withIncludeFilter.notRun, [
    {
      folder: '.',
      file: 'CMakePresets.json',
      reason: 'filters tests through CMake test preset "unit" (-R ^unit_)',
    },
  ]);

  // Twin: single test preset without any filter emits no notRun entry.
  const withoutFilter = commands(
    project({
      ...shop,
      ...presetFile({
        version: 3,
        configurePresets: [{ name: 'default' }],
        testPresets: [{ name: 'default', configurePreset: 'default' }],
      }),
    }),
  );
  assert.ok(typeof withoutFilter !== 'string', String(withoutFilter));
  assert.equal(withoutFilter.notRun, undefined);
});

test('V1.363: CMake off test option beside one preset is named unless the configure preset switches it on', () => {
  const optional =
    `${shop['CMakeLists.txt']}option(BUILD_INTEGRATION_TESTS "integration" OFF)\n` +
    'if(BUILD_INTEGRATION_TESTS)\n  add_test(NAME integration COMMAND integration)\nendif()\n';

  // Named when off and not switched on by the single configure preset.
  const offWithPreset = commands(
    project({
      ...shop,
      'CMakeLists.txt': optional,
      ...presetFile({
        version: 4,
        configurePresets: [{ name: 'ci', generator: 'Ninja', binaryDir: 'build' }],
        testPresets: [{ name: 'ci', configurePreset: 'ci' }],
      }),
    }),
  );
  assert.ok(typeof offWithPreset !== 'string', String(offWithPreset));
  assert.deepEqual(offWithPreset.notRun, [
    {
      folder: '.',
      file: 'CMakeLists.txt',
      reason: 'filters tests through CMake option BUILD_INTEGRATION_TESTS off',
    },
  ]);

  // Quiet when the configure preset switches the option on (string, bool, typed object, Y, non-zero number, or inherited).
  for (const presets of [
    {
      version: 4,
      configurePresets: [
        {
          name: 'ci',
          generator: 'Ninja',
          binaryDir: 'build',
          cacheVariables: { BUILD_INTEGRATION_TESTS: 'ON' },
        },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
    {
      version: 4,
      configurePresets: [
        {
          name: 'ci',
          generator: 'Ninja',
          binaryDir: 'build',
          cacheVariables: { BUILD_INTEGRATION_TESTS: 'Y' },
        },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
    {
      version: 4,
      configurePresets: [
        {
          name: 'ci',
          generator: 'Ninja',
          binaryDir: 'build',
          cacheVariables: { BUILD_INTEGRATION_TESTS: '2' },
        },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
    {
      version: 4,
      configurePresets: [
        {
          name: 'ci',
          generator: 'Ninja',
          binaryDir: 'build',
          cacheVariables: { BUILD_INTEGRATION_TESTS: '-0.5' },
        },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
    {
      version: 4,
      configurePresets: [
        {
          name: 'ci',
          generator: 'Ninja',
          binaryDir: 'build',
          cacheVariables: { BUILD_INTEGRATION_TESTS: { type: 'BOOL', value: true } },
        },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
    {
      version: 4,
      configurePresets: [
        { name: 'base', hidden: true, cacheVariables: { BUILD_INTEGRATION_TESTS: 'TRUE' } },
        { name: 'ci', inherits: 'base', generator: 'Ninja', binaryDir: 'build' },
      ],
      testPresets: [{ name: 'ci', configurePreset: 'ci' }],
    },
  ]) {
    const enabled = commands(
      project({ ...shop, 'CMakeLists.txt': optional, ...presetFile(presets) }),
    );
    assert.ok(typeof enabled !== 'string', String(enabled));
    assert.equal(enabled.notRun, undefined);
  }

  // Zero numeric values in cacheVariables keep the option off and reported.
  for (const zeroValue of ['0', '0.0', 0]) {
    const stillOff = commands(
      project({
        ...shop,
        'CMakeLists.txt': optional,
        ...presetFile({
          version: 4,
          configurePresets: [
            {
              name: 'ci',
              generator: 'Ninja',
              binaryDir: 'build',
              cacheVariables: { BUILD_INTEGRATION_TESTS: zeroValue },
            },
          ],
          testPresets: [{ name: 'ci', configurePreset: 'ci' }],
        }),
      }),
    );
    assert.ok(typeof stillOff !== 'string', String(stillOff));
    assert.deepEqual(stillOff.notRun, [
      {
        folder: '.',
        file: 'CMakeLists.txt',
        reason: 'filters tests through CMake option BUILD_INTEGRATION_TESTS off',
      },
    ]);
  }

  // Unchanged wording when no preset is present.
  const withoutPreset = commands(project({ ...shop, 'CMakeLists.txt': optional }));
  assert.ok(typeof withoutPreset !== 'string', String(withoutPreset));
  assert.deepEqual(withoutPreset.notRun, [
    {
      folder: '.',
      file: 'CMakeLists.txt',
      reason: 'leaves option BUILD_INTEGRATION_TESTS off',
    },
  ]);

  // Deciding off option (gates every add_test) beside a single preset is named unless enabled by cacheVariables.
  const decidingOnly = [
    'cmake_minimum_required(VERSION 3.21)',
    'project(shop CXX)',
    'option(BUILD_TESTING "Build tests" OFF)',
    'if(BUILD_TESTING)',
    '  enable_testing()',
    '  add_test(NAME fast COMMAND fast)',
    'endif()',
  ].join('\n');
  const decidingOff = commands(
    project({
      'tests/fast.cpp': 'int main(){return 0;}\n',
      'CMakeLists.txt': decidingOnly,
      ...presetFile({
        version: 4,
        configurePresets: [{ name: 'ci', generator: 'Ninja', binaryDir: 'build' }],
        testPresets: [{ name: 'ci', configurePreset: 'ci' }],
      }),
    }),
  );
  assert.ok(typeof decidingOff !== 'string', String(decidingOff));
  assert.deepEqual(decidingOff.notRun, [
    {
      folder: '.',
      file: 'CMakeLists.txt',
      reason: 'filters tests through CMake option BUILD_TESTING off',
    },
  ]);
  const decidingOn = commands(
    project({
      'tests/fast.cpp': 'int main(){return 0;}\n',
      'CMakeLists.txt': decidingOnly,
      ...presetFile({
        version: 4,
        configurePresets: [
          {
            name: 'ci',
            generator: 'Ninja',
            binaryDir: 'build',
            cacheVariables: { BUILD_TESTING: 'ON' },
          },
        ],
        testPresets: [{ name: 'ci', configurePreset: 'ci' }],
      }),
    }),
  );
  assert.ok(typeof decidingOn !== 'string', String(decidingOn));
  assert.equal(decidingOn.notRun, undefined);

  // Direct gate and optional addition beside a variable-mediated option all stay reported unless enabled.
  const mixedGates = [
    'cmake_minimum_required(VERSION 3.21)',
    'project(shop CXX)',
    'enable_testing()',
    'add_test(NAME base COMMAND base)',
    'option(BUILD_INTEGRATION_TESTS "Build integration tests" OFF)',
    'option(BUILD_UNIT_TESTS "Build unit tests" OFF)',
    'set(RUN_UNITS ${BUILD_UNIT_TESTS})',
    'if(BUILD_INTEGRATION_TESTS)',
    '  add_test(NAME integration COMMAND integration)',
    'endif()',
    'if(RUN_UNITS)',
    '  add_test(NAME fast COMMAND fast)',
    'endif()',
  ].join('\n');
  const onlyUnitOn = commands(
    project({
      'tests/fast.cpp': 'int main(){return 0;}\n',
      'CMakeLists.txt': mixedGates,
      ...presetFile({
        version: 4,
        configurePresets: [
          {
            name: 'ci',
            generator: 'Ninja',
            binaryDir: 'build',
            cacheVariables: { BUILD_UNIT_TESTS: 'ON' },
          },
        ],
        testPresets: [{ name: 'ci', configurePreset: 'ci' }],
      }),
    }),
  );
  assert.ok(typeof onlyUnitOn !== 'string', String(onlyUnitOn));
  assert.deepEqual(onlyUnitOn.notRun, [
    {
      folder: '.',
      file: 'CMakeLists.txt',
      reason: 'filters tests through CMake option BUILD_INTEGRATION_TESTS off',
    },
  ]);
});
