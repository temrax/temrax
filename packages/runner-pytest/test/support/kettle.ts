// An invented project ("kettle") as pytest 9.2.0 lists and reports it: the bytes below are pytest's
// own output for that project on Windows, with the host name, the time stamp, the durations and the
// traceback texts (which hold host paths) replaced by invented values. Nothing else is changed.

export const kettleMembers = [
  'tests/sub/test_deep.py',
  'tests/test_errors.py',
  'tests/test_kettle.py',
  'tests/test_skipped_module.py',
] as const;

/** `python -X utf8 -m pytest --collect-only --verbosity -1 -rN --color=no -W ignore --rootdir=.` */
export const kettleListing = [
  'tests/sub/test_deep.py::test_one',
  'tests/test_errors.py::test_setup_breaks',
  'tests/test_errors.py::test_teardown_after_pass',
  'tests/test_errors.py::test_teardown_after_fail',
  'tests/test_kettle.py::test_boils',
  'tests/test_kettle.py::test_leaks',
  'tests/test_kettle.py::test_descale',
  'tests/test_kettle.py::test_whistle',
  'tests/test_kettle.py::test_lid',
  'tests/test_kettle.py::test_strict_lid',
  'tests/test_kettle.py::test_cups[1]',
  'tests/test_kettle.py::test_cups[two]',
  'tests/test_kettle.py::test_cups[caf\\xe9]',
  'tests/test_kettle.py::TestSpout::test_pour',
  'tests/test_kettle.py::TestSpout::TestTip::test_drip',
  '',
  '15 tests collected in 0.01s',
  '',
].join('\r\n');

/** The cases of `python -m pytest --rootdir=. --junitxml=.temrax/reports/pytest.xml`, in order. */
export const kettleCases = [
  '<testcase classname="" name="tests.test_skipped_module" time="0.001"><skipped message="collection skipped">invented traceback</skipped></testcase>',
  '<testcase classname="tests.sub.test_deep" name="test_one" time="0.001" />',
  '<testcase classname="tests.test_errors" name="test_setup_breaks" time="0.001"><error message="failed on setup with &quot;RuntimeError: plate is cold&quot;">invented traceback</error></testcase>',
  '<testcase classname="tests.test_errors" name="test_teardown_after_pass" time="0.001"><error message="failed on teardown with &quot;RuntimeError: handle cracked&quot;">invented traceback</error></testcase>',
  '<testcase classname="tests.test_errors" name="test_teardown_after_fail" time="0.001"><failure message="assert False">invented traceback</failure></testcase>',
  '<testcase classname="tests.test_errors" name="test_teardown_after_fail" time="0.001"><error message="failed on teardown with &quot;RuntimeError: handle cracked&quot;">invented traceback</error></testcase>',
  '<testcase classname="tests.test_kettle" name="test_boils" time="0.001" />',
  '<testcase classname="tests.test_kettle" name="test_leaks" time="0.001"><failure message="AssertionError: assert \'dry\' == \'wet\'&#10;  &#10;  - wet&#10;  + dry">invented traceback</failure></testcase>',
  '<testcase classname="tests.test_kettle" name="test_descale" time="0.001"><skipped type="pytest.skip" message="no vinegar">invented traceback</skipped></testcase>',
  '<testcase classname="tests.test_kettle" name="test_whistle" time="0.001"><skipped type="pytest.xfail" message="lid sticks" /></testcase>',
  '<testcase classname="tests.test_kettle" name="test_lid" time="0.001" />',
  '<testcase classname="tests.test_kettle" name="test_strict_lid" time="0.001"><failure message="[XPASS(strict)] lid must stick">invented traceback</failure></testcase>',
  '<testcase classname="tests.test_kettle" name="test_cups[1]" time="0.001" />',
  '<testcase classname="tests.test_kettle" name="test_cups[two]" time="0.001" />',
  '<testcase classname="tests.test_kettle" name="test_cups[caf\\xe9]" time="0.001" />',
  '<testcase classname="tests.test_kettle.TestSpout" name="test_pour" time="0.001" />',
  '<testcase classname="tests.test_kettle.TestSpout.TestTip" name="test_drip" time="0.001" />',
] as const;

/**
 * A report of `cases` in pytest's shape, its counts as pytest writes them for these cases: every
 * element counts as a test, its failure, error and skip marks as failures, errors and skips.
 */
export function pytestReport(cases: readonly string[]): string {
  const count = (mark: string) => cases.filter((entry) => entry.includes(`<${mark} `)).length;
  return (
    '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
    `<testsuite name="pytest" errors="${count('error')}" failures="${count('failure')}" ` +
    `skipped="${count('skipped')}" tests="${cases.length}" time="0.001" ` +
    'timestamp="2026-01-01T00:00:00.000000+00:00" hostname="invented-host">' +
    cases.join('') +
    '</testsuite></testsuites>'
  );
}

/** pytest's own report of the kettle run, byte for byte after the replacements named above. */
export const kettleReport = pytestReport(kettleCases);

export const bytes = (text: string) => new TextEncoder().encode(text);

/** The invented project itself, as the listing and report above come from it. */
export const kettleProject: Readonly<Record<string, string>> = {
  'tests/test_kettle.py': [
    'import pytest',
    '',
    '',
    'def test_boils():',
    '    assert 100 == 100',
    '',
    '',
    'def test_leaks():',
    '    assert "dry" == "wet"',
    '',
    '',
    'def test_descale():',
    '    pytest.skip("no vinegar")',
    '',
    '',
    '@pytest.mark.xfail(reason="lid sticks")',
    'def test_whistle():',
    '    assert False',
    '',
    '',
    '@pytest.mark.xfail(reason="lid sticks")',
    'def test_lid():',
    '    assert True',
    '',
    '',
    '@pytest.mark.xfail(reason="lid must stick", strict=True)',
    'def test_strict_lid():',
    '    assert True',
    '',
    '',
    '@pytest.mark.parametrize("cups", [1, "two", "caf\u00e9"])',
    'def test_cups(cups):',
    '    assert cups',
    '',
    '',
    'class TestSpout:',
    '    def test_pour(self):',
    '        assert True',
    '',
    '    class TestTip:',
    '        def test_drip(self):',
    '            assert True',
    '',
  ].join('\n'),
  'tests/test_errors.py': [
    'import pytest',
    '',
    '',
    '@pytest.fixture',
    'def cold_plate():',
    '    raise RuntimeError("plate is cold")',
    '',
    '',
    '@pytest.fixture',
    'def cracked_handle():',
    '    yield 1',
    '    raise RuntimeError("handle cracked")',
    '',
    '',
    'def test_setup_breaks(cold_plate):',
    '    assert True',
    '',
    '',
    'def test_teardown_after_pass(cracked_handle):',
    '    assert True',
    '',
    '',
    'def test_teardown_after_fail(cracked_handle):',
    '    assert False',
    '',
  ].join('\n'),
  'tests/test_skipped_module.py': [
    'import pytest',
    '',
    'pytest.skip("no stove today", allow_module_level=True)',
    '',
    '',
    'def test_hidden():',
    '    assert True',
    '',
  ].join('\n'),
  'tests/sub/test_deep.py': 'def test_one():\n    assert True\n',
};
