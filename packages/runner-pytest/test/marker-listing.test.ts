import assert from 'node:assert/strict';
import test from 'node:test';
import { readPytestEvidence, readPytestListing } from '@temrax/runner-pytest';

const members = ['test_version.py'];
const encode = (text: string) => new TextEncoder().encode(text);
const listed = (summary: string) =>
  encode(`test_version.py::test_rc\ntest_version.py::test_final\n\n${summary} in 3.59s\n`);
const filtered = listed('2/448 tests collected (446 deselected)');

test('a configured marker that selects all cases keeps plain pytest subtest counts', () => {
  const result = readPytestEvidence({
    members,
    listing: encode('test_version.py::test_rc\n\n1 test collected in 0.01s\n'),
    marker: true,
    exit: 0,
    report: encode(
      '<testsuites><testsuite name="pytest" tests="5" failures="0" errors="0" skipped="0">' +
        '<testcase classname="test_version" name="test_rc"/></testsuite></testsuites>',
    ),
  });
  assert.equal(result.outcome, 'read');
  if (result.outcome === 'read') assert.equal(result.cases.total, 1);
});

test('a named marker permits the pytest selection only with the exact three counts', () => {
  assert.equal(readPytestListing(filtered, members).outcome, 'refused');
  assert.equal(readPytestListing(filtered, members, true).outcome, 'read');
  for (const summary of [
    '1/447 tests collected (446 deselected)',
    '2/447 tests collected (446 deselected)',
    '2/448 tests collected (445 deselected)',
    '2/2 tests collected (0 deselected)',
    '2/448 tests collected (446 deselected) extra',
    '2/448 tests collected (446 skipped)',
    '2/448 tests collected (0446 deselected)',
    '2/9007199254740993 tests collected (9007199254740990 deselected)',
  ]) {
    assert.equal(readPytestListing(listed(summary), members, true).outcome, 'refused', summary);
  }
  assert.equal(readPytestListing(listed('2 tests collected'), members).outcome, 'read');
});

test('the run must account for the selected cases and declare exactly that count', () => {
  function read(tests: number, marker: boolean, second = 'test_final') {
    return readPytestEvidence({
      members,
      listing: filtered,
      marker,
      exit: 0,
      report: encode(
        `<testsuites><testsuite name="pytest" tests="${tests}" failures="0" errors="0" skipped="0">` +
          '<testcase classname="test_version" name="test_rc"/>' +
          `<testcase classname="test_version" name="${second}"/></testsuite></testsuites>`,
      ),
    });
  }
  assert.equal(read(2, false).outcome, 'refused');
  assert.equal(read(2, true).outcome, 'read');
  assert.equal(read(3, true).outcome, 'refused');
  assert.equal(read(2, true, 'test_other').outcome, 'refused');
});
