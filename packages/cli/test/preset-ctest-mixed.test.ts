import assert from 'node:assert/strict';
import { test } from 'node:test';
import { project } from './support/init-project.ts';

const swift = {
  'Package.swift': 'let package = Package(name: "Shop", targets: [.testTarget(name: "ShopTests")])',
  'Tests/ShopTests/Cart.swift': 'import Testing',
};
const root = 'project(Shop LANGUAGES C Swift)\ninclude(CTest)\n';

test('including CTest alone adds no test to a mixed project with another suite', async (t) => {
  const rows: [string, string, Record<string, string>, boolean][] = [
    ['only the module', '', {}, false],
    ['comment', '# add_test(NAME one COMMAND check)', {}, false],
    [
      'local helper',
      'include(Installer)\ninstall_shop()',
      {
        'cmake/Installer.cmake': 'function(install_shop)\ninstall(TARGETS shop)\nendfunction()',
      },
      false,
    ],
    ['explicit', 'add_test(NAME one COMMAND check)', {}, true],
    ['gtest', 'gtest_discover_tests(shop)', {}, true],
    ['catch', 'catch_discover_tests(shop)', {}, true],
    ['doctest', 'doctest_discover_tests(shop)', {}, true],
    ['other tracked file', '', { 'parts/unit.cmake': 'add_test(NAME one COMMAND check)' }, true],
    ['install template', '', { 'cmake/Config.cmake.in': 'include(@EXPORTS@)' }, false],
    ['test template', '', { 'cmake/Config.cmake.in': 'add_test(NAME one COMMAND check)' }, true],
    [
      'macro registers',
      'tests()',
      { 'unit.cmake': 'macro(tests)\nadd_test(NAME one COMMAND check)\nendmacro()' },
      true,
    ],
    ['unknown macro', 'collect_shop_cases()', {}, true],
    ['unread include', 'include(unavailable)', {}, true],
    ['computed call', 'cmake_language(CALL ${name})', {}, true],
    ['explicit enable', 'enable_testing()', {}, true],
    [
      'CTest loads an arbitrary script at test time',
      'set_property(DIRECTORY APPEND PROPERTY TEST_INCLUDE_FILES "${CMAKE_CURRENT_SOURCE_DIR}/tests/check.ctest")',
      { 'tests/check.ctest': 'add_test(registered cmake -E true)' },
      true,
    ],
    [
      'legacy test include',
      'set_property(DIRECTORY PROPERTY "TEST_INCLUDE_FILE" check.inc)',
      { 'check.inc': 'add_test(registered cmake -E true)' },
      true,
    ],
    ['unresolved property', 'set_property(DIRECTORY PROPERTY ${prop} check.inc)', {}, true],
    ['unresolved scope', 'set_property(${scope} PROPERTY TEST_INCLUDE_FILES missing)', {}, true],
    ['other directory property', 'set_property(DIRECTORY PROPERTY LABELS shop)', {}, false],
    ['target property', 'set_property(TARGET shop PROPERTY FOLDER tests)', {}, false],
  ];
  for (const [name, addition, files, ctest] of rows) {
    const p = project(t, { ...swift, 'CMakeLists.txt': root + addition, ...files });
    const { exit, answer } = await p.init();
    assert.equal(exit, 0, name);
    assert.deepEqual(
      p.commands().map((c) => c.name),
      ctest ? ['ctest', 'swift'] : ['swift'],
      name,
    );
    assert.equal(
      (p.shown().match(/no tracked CMake file registers a test/gu) ?? []).length,
      ctest ? 0 : 1,
      name,
    );
    assert.equal(
      Boolean(answer.notRun?.some((item: { file: string }) => item.file === 'CMakeLists.txt')),
      !ctest,
      name,
    );
  }
});

test('a marker without another test suite keeps the CMake command', async (t) => {
  const rows: Record<string, string>[] = [
    {},
    { 'Package.swift': 'let package = Package(name: "Shop", targets: [])' },
  ];
  for (const files of rows) {
    const p = project(t, { ...files, 'CMakeLists.txt': root });
    assert.equal((await p.init()).exit, 0);
    assert.deepEqual(
      p.commands().map((c) => c.name),
      ['ctest'],
    );
    assert.doesNotMatch(p.shown(), /no tracked CMake file registers a test/u);
  }
});
