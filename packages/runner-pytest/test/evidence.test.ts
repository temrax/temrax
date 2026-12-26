// pytest's listing and JUnit report read exactly (claim 8 at the runner's input boundary, claim 18
// at the runner boundary): every refused example next to the accepted twin it differs from.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  junitIdentity,
  maximumListingBytes,
  membersCollide,
  readPytestEvidence,
  readPytestListing,
  stripMemoryAddress,
} from '@temrax/runner-pytest';
import {
  bytes,
  kettleCases,
  kettleListing,
  kettleMembers,
  kettleReport,
  pytestReport,
} from './support/kettle.ts';

const read = (overrides: { report?: string; listing?: string | null; exit?: number | null } = {}) =>
  readPytestEvidence({
    members: kettleMembers,
    report: bytes(overrides.report ?? kettleReport),
    listing: overrides.listing === null ? null : bytes(overrides.listing ?? kettleListing),
    exit: overrides.exit === undefined ? 1 : overrides.exit,
  });
const reason = (evidence: ReturnType<typeof read>) =>
  evidence.outcome === 'refused' ? evidence.reason : 'read';
const listingWith = (
  cases: readonly string[],
  summary = `${cases.length} ${cases.length === 1 ? 'test' : 'tests'} collected in 0.01s`,
) => [...cases, '', summary, ''].join('\r\n');
const kettleIds = kettleListing.split('\r\n').slice(0, -3);

test('pytest node IDs map to the classname and name pytest writes', () => {
  assert.deepEqual(junitIdentity('tests/test_a.py::test_ok'), {
    classname: 'tests.test_a',
    name: 'test_ok',
  });
  assert.deepEqual(junitIdentity('tests/test_a.py::TestBox::TestIn::test_n[1]'), {
    classname: 'tests.test_a.TestBox.TestIn',
    name: 'test_n[1]',
  });
  // Parameters are one opaque bracket, whatever they hold.
  assert.deepEqual(junitIdentity('tests/test_a.py::test_ids[a::b]'), {
    classname: 'tests.test_a',
    name: 'test_ids[a::b]',
  });
  assert.deepEqual(junitIdentity('tests/test_a.py::test_ids[[q]]'), {
    classname: 'tests.test_a',
    name: 'test_ids[[q]]',
  });
  // A doctest file keeps its suffix; a whole file is an entry with an empty classname.
  assert.deepEqual(junitIdentity('docs/test_notes.txt::test_notes.txt'), {
    classname: 'docs.test_notes.txt',
    name: 'test_notes.txt',
  });
  assert.deepEqual(junitIdentity('tests/test_broken.py'), {
    classname: '',
    name: 'tests.test_broken',
  });
});

test('the kettle report reads against its listing as pytest counted it', () => {
  const evidence = read();
  assert.equal(evidence.outcome, 'read');
  assert.deepEqual(evidence.outcome === 'read' && evidence.cases, {
    total: 15,
    passed: 8,
    failed: 5,
    skipped: 2,
  });
  assert.deepEqual(evidence.outcome === 'read' && evidence.files, [
    { path: 'tests/sub/test_deep.py', cases: 1, passed: 1, failed: 0, skipped: 0 },
    // A setup error, a teardown error after a pass, and a failure followed by a teardown error.
    { path: 'tests/test_errors.py', cases: 3, passed: 0, failed: 3, skipped: 0 },
    { path: 'tests/test_kettle.py', cases: 11, passed: 7, failed: 2, skipped: 2 },
    // Skipped while being collected: no case.
    { path: 'tests/test_skipped_module.py', cases: 0, passed: 0, failed: 0, skipped: 0 },
  ]);
  // The same listing with line feeds only, as pytest writes it on Linux and macOS.
  assert.equal(reason(read({ listing: kettleListing.replaceAll('\r\n', '\n') })), 'read');
});

test('a green run needs exit 0, a red one exit 1; any other exit is no result', () => {
  const green = pytestReport(kettleCases.filter((entry) => !/<(?:failure|error) /u.test(entry)));
  const greenIds = kettleIds.filter((id) => !/test_errors|test_leaks|test_strict_lid/u.test(id));
  const greenListing = listingWith(greenIds);
  assert.equal(reason(read({ report: green, listing: greenListing, exit: 0 })), 'read');
  assert.equal(
    reason(read({ report: green, listing: greenListing, exit: 1 })),
    'inconsistent_exit',
  );
  assert.equal(reason(read({ exit: 1 })), 'read');
  for (const exit of [0, 2, 3, 4, 5, null])
    assert.equal(reason(read({ exit })), 'inconsistent_exit', `exit ${exit}`);
});

test('the report must account for exactly the listed cases', () => {
  // A listed case missing (an early stop, a filter): no result.
  const withoutBoils = kettleCases.filter((entry) => !entry.includes('"test_boils"'));
  assert.equal(reason(read({ report: pytestReport(withoutBoils) })), 'missing_case');
  // A case the listing does not name, or a prefixed classname.
  const extra = [
    ...kettleCases,
    '<testcase classname="tests.test_kettle" name="test_extra" time="0.001" />',
  ];
  assert.equal(reason(read({ report: pytestReport(extra) })), 'foreign_case');
  const prefixed = kettleCases.map((entry) =>
    entry.replace('classname="tests.', 'classname="x.tests.'),
  );
  assert.equal(reason(read({ report: pytestReport(prefixed) })), 'foreign_case');
  // A case written twice, unless a failed call is followed by a failed teardown.
  const twice = [...kettleCases, kettleCases[6]!];
  assert.equal(reason(read({ report: pytestReport(twice) })), 'repeated_case');
  const swapped = [...kettleCases];
  [swapped[4], swapped[5]] = [swapped[5]!, swapped[4]!];
  assert.equal(reason(read({ report: pytestReport(swapped) })), 'repeated_case');
  const thrice = [...kettleCases.slice(0, 6), kettleCases[5]!, ...kettleCases.slice(6)];
  assert.equal(reason(read({ report: pytestReport(thrice) })), 'repeated_case');
});

test('pytest entries for whole files are never cases', () => {
  // A collection error refuses; a module entry that is not a skip at collection refuses.
  const broken = [
    ...kettleCases,
    '<testcase classname="" name="tests.sub.test_deep" time="0.000"><error message="collection failure">invented traceback</error></testcase>',
  ];
  assert.equal(reason(read({ report: pytestReport(broken) })), 'collection_error');
  const passing = kettleCases.map((entry, index) =>
    index === 0 ? '<testcase classname="" name="tests.test_skipped_module" time="0.001" />' : entry,
  );
  assert.equal(reason(read({ report: pytestReport(passing) })), 'unreadable_report');
  const typed = kettleCases.map((entry, index) =>
    index === 0 ? entry.replace('<skipped message', '<skipped type="pytest.skip" message') : entry,
  );
  assert.equal(reason(read({ report: pytestReport(typed) })), 'unreadable_report');
  // A pass in a second try is no pass of this run.
  const retried = kettleReport.replace(/ \/>/u, '><flakyFailure/></testcase>');
  assert.notEqual(retried, kettleReport);
  assert.equal(reason(read({ report: retried })), 'unreadable_report');
  // An entry of no member (a package, pytest's internal error) or a second entry of one file.
  const internal = [
    ...kettleCases,
    '<testcase classname="pytest" name="internal" time="0.000"><error message="internal error">invented traceback</error></testcase>',
  ];
  assert.equal(reason(read({ report: pytestReport(internal) })), 'foreign_case');
  assert.equal(
    reason(read({ report: pytestReport([...kettleCases, kettleCases[0]!]) })),
    'repeated_case',
  );
  // A module skipped at collection whose cases were listed contradicts the listing, even when
  // the report also writes those cases as passed.
  const listed = listingWith([...kettleIds, 'tests/test_skipped_module.py::test_hidden']);
  assert.equal(reason(read({ listing: listed })), 'inconsistent_report');
  const alsoPassed = [
    ...kettleCases,
    '<testcase classname="tests.test_skipped_module" name="test_hidden" time="0.001" />',
  ];
  assert.equal(
    reason(read({ listing: listed, report: pytestReport(alsoPassed) })),
    'inconsistent_report',
  );
});

test('the suite counts must be pytest\u2019s own tally of the written entries', () => {
  // A passing case counted as skipped, a skip not counted, a failure counted as an error: no
  // result (the shared reader already refuses counts below the written marks).
  const counted = (from: string, to: string) =>
    reason(read({ report: kettleReport.replace(from, to) }));
  assert.equal(counted('skipped="3"', 'skipped="4"'), 'inconsistent_report');
  assert.equal(counted('skipped="3"', 'skipped="2"'), 'unreadable_report');
  assert.equal(
    counted('errors="3" failures="3"', 'errors="2" failures="4"'),
    'inconsistent_report',
  );
  // Counts a reporter may leave out are pytest's to write.
  assert.equal(counted(' skipped="3"', ''), 'inconsistent_report');
  const green = ['<testcase classname="tests.sub.test_deep" name="test_one" time="0.001" />'];
  const one = (counts: string) =>
    '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
    `<testsuite name="pytest" ${counts} time="0.001">` +
    green.join('') +
    '</testsuite></testsuites>';
  const members = ['tests/sub/test_deep.py'];
  const listing = bytes(listingWith(['tests/sub/test_deep.py::test_one']));
  const evidence = (counts: string) =>
    readPytestEvidence({ members, report: bytes(one(counts)), listing, exit: 0 });
  assert.equal(evidence('errors="0" failures="0" skipped="0" tests="1"').outcome, 'read');
  // V1.115 F4b: pytest 9 subtests increment tests above testcase count on both green and red runs,
  // while missing/extra/mismatched failure counts still refuse.
  assert.equal(evidence('errors="0" failures="0" skipped="0" tests="5"').outcome, 'read');
  const redWithSubtests =
    '<?xml version="1.0" encoding="utf-8"?><testsuites name="pytest tests">' +
    '<testsuite name="pytest" errors="0" failures="1" skipped="0" tests="5" time="0.001">' +
    '<testcase classname="tests.sub.test_deep" name="test_one" time="0.001"><failure message="boom">trace</failure></testcase>' +
    '</testsuite></testsuites>';
  const redResult = readPytestEvidence({
    members,
    report: bytes(redWithSubtests),
    listing,
    exit: 1,
    exact: true,
  });
  assert.equal(redResult.outcome, 'read');
  assert.deepEqual(redResult.outcome === 'read' && redResult.cases, {
    total: 1,
    passed: 0,
    failed: 1,
    skipped: 0,
  });
  assert.equal(redResult.outcome === 'read' && redResult.files[0]?.detail?.[0]?.outcome, 'failed');
  const fewerTests = evidence('errors="0" failures="0" skipped="0" tests="0"');
  assert.equal(fewerTests.outcome === 'refused' && fewerTests.reason, 'unreadable_report');
  const missingTests = evidence('errors="0" failures="0" skipped="0"');
  assert.equal(missingTests.outcome === 'refused' && missingTests.reason, 'inconsistent_report');
  const missingListed = readPytestEvidence({
    members,
    report: bytes(one('errors="0" failures="0" skipped="0" tests="5"')),
    listing: bytes(
      listingWith(['tests/sub/test_deep.py::test_one', 'tests/sub/test_deep.py::test_two']),
    ),
    exit: 0,
  });
  assert.equal(missingListed.outcome === 'refused' && missingListed.reason, 'missing_case');
  const extraFailureCount = evidence('errors="0" failures="1" skipped="0" tests="5"');
  assert.equal(
    extraFailureCount.outcome === 'refused' && extraFailureCount.reason,
    'unreadable_report',
  );
  const extraErrorCount = evidence('errors="1" failures="0" skipped="0" tests="5"');
  assert.equal(
    extraErrorCount.outcome === 'refused' && extraErrorCount.reason,
    'unreadable_report',
  );
  const contradicting = evidence('errors="0" failures="0" skipped="1" tests="1"');
  assert.equal(contradicting.outcome === 'refused' && contradicting.reason, 'inconsistent_report');
});

test('a file attribute, where pytest writes one, must name the case\u2019s own member', () => {
  // Family xunit1: cases with the platform's separator, a file entry with `/`.
  const withFiles = (separator: string, override?: [string, string]) =>
    pytestReport(
      kettleCases.map((entry) => {
        const match = /classname="([^"]*)" name="([^"]*)"/u.exec(entry)!;
        const member =
          match[1] === ''
            ? 'tests/test_skipped_module.py'
            : kettleMembers.find((path) =>
                match[1]!.startsWith(path.slice(0, -3).replaceAll('/', '.')),
              )!;
        const written =
          override !== undefined && match[2] === override[0]
            ? override[1]
            : match[1] === ''
              ? member
              : member.replaceAll('/', separator);
        return entry.replace(' time=', ` file="${written}" line="1" time=`);
      }),
    );
  const at = (report: string, separator: string) =>
    reason(
      readPytestEvidence({
        members: kettleMembers,
        report: bytes(report),
        listing: bytes(kettleListing),
        exit: 1,
        separator,
      }),
    );
  assert.equal(at(withFiles('\\'), '\\'), 'read');
  assert.equal(at(withFiles('/'), '/'), 'read');
  assert.equal(at(withFiles('\\', ['test_boils', 'tests\\test_errors.py']), '\\'), 'foreign_case');
  assert.equal(at(withFiles('\\', ['test_boils', 'tests/not_a_member.py']), '\\'), 'foreign_case');
  assert.equal(
    at(withFiles('/', ['tests.test_skipped_module', 'tests/test_kettle.py']), '/'),
    'foreign_case',
  );
});

test('marks pytest does not write for a case refuse the report', () => {
  const untyped = kettleCases.map((entry) =>
    entry.replace('<skipped type="pytest.skip" message', '<skipped message'),
  );
  assert.equal(reason(read({ report: pytestReport(untyped) })), 'unreadable_report');
  const otherType = kettleCases.map((entry) => entry.replace('pytest.xfail', 'custom.skip'));
  assert.equal(reason(read({ report: pytestReport(otherType) })), 'unreadable_report');
  const skippedFailure = kettleCases.map((entry) =>
    entry.replace(
      '<skipped type="pytest.xfail" message="lid sticks" />',
      '<skipped type="pytest.xfail" message="lid sticks" /><failure message="x">y</failure>',
    ),
  );
  // A skip with a failure is no mark pytest writes; its counts cannot be pytest's either.
  assert.equal(reason(read({ report: pytestReport(skippedFailure) })), 'inconsistent_report');
});

test('an unreadable report or a second suite is no result', () => {
  assert.equal(reason(read({ report: '' })), 'unreadable_report');
  assert.equal(
    reason(read({ report: kettleReport.replace('</testsuites>', '') })),
    'unreadable_report',
  );
  // Counts that contradict the cases (as pytest writes a test whose setup and teardown both fail).
  assert.equal(
    reason(read({ report: kettleReport.replace('errors="3"', 'errors="4"') })),
    'unreadable_report',
  );
  const split = kettleReport.replace(
    '<testcase classname="tests.test_kettle" name="test_boils"',
    '</testsuite><testsuite name="pytest" tests="11"><testcase classname="tests.test_kettle" name="test_boils"',
  );
  assert.equal(reason(read({ report: split })), 'unreadable_report');
});

test('members pytest names alike are refused before any case is attributed', () => {
  // A dotted file name and a folder give one dotted name; a file and a folder of its name too.
  for (const members of [
    ['tests/test_a.test_b.py', 'tests/test_a/test_b.py'],
    ['tests/test_a.py', 'tests/test_a/test_b.py'],
  ]) {
    const listing = listingWith([`${members[0]}::test_ok`]);
    const report = pytestReport([
      '<testcase classname="tests.test_a.test_b" name="test_ok" time="0.001" />',
    ]);
    const evidence = readPytestEvidence({
      members,
      report: bytes(report),
      listing: bytes(listing),
      exit: 0,
    });
    assert.equal(evidence.outcome === 'refused' && evidence.reason, 'ambiguous_case');
    assert.equal(membersCollide(members), true);
  }
  // The valid twin: one member alone reads.
  const alone = readPytestEvidence({
    members: ['tests/test_a.test_b.py'],
    report: bytes(
      pytestReport(['<testcase classname="tests.test_a.test_b" name="test_ok" time="0.001" />']),
    ),
    listing: bytes(listingWith(['tests/test_a.test_b.py::test_ok'])),
    exit: 0,
  });
  assert.equal(alone.outcome, 'read');
  assert.equal(
    membersCollide(['tests/test_a.py', 'tests/test_ab/test_b.py', 'tests/test_a-b.py']),
    false,
  );
});

test('two listed cases with one written pair are ambiguous', () => {
  const members = ['tests/test_a.py', 'tests/test_a/TestB.py'];
  const listing = listingWith(['tests/test_a.py::TestB::test_c', 'tests/test_a/TestB.py::test_c']);
  const report = pytestReport([
    '<testcase classname="tests.test_a.TestB" name="test_c" time="0.001" />',
    '<testcase classname="tests.test_a.TestB" name="test_c" time="0.001" />',
  ]);
  const evidence = readPytestEvidence({
    members,
    report: bytes(report),
    listing: bytes(listing),
    exit: 0,
  });
  assert.equal(evidence.outcome === 'refused' && evidence.reason, 'ambiguous_case');
  // Two members whose files pytest names alike: their entries cannot be told apart.
  const alike = ['a/b.py', 'a.b.py'];
  const entry = pytestReport([
    '<testcase classname="" name="a.b" time="0.001"><skipped message="collection skipped">x</skipped></testcase>',
    '<testcase classname="a.b" name="test_x" time="0.001" />',
  ]);
  const ambiguous = readPytestEvidence({
    members: alike,
    report: bytes(entry),
    listing: bytes(listingWith(['a.b.py::test_x'])),
    exit: 0,
  });
  assert.equal(ambiguous.outcome === 'refused' && ambiguous.reason, 'ambiguous_case');
});

test('without a readable listing a report proves nothing', () => {
  assert.equal(reason(read({ listing: null })), 'missing_listing');
  assert.equal(reason(read({ listing: '' })), 'unreadable_listing');
  assert.equal(
    reason(read({ listing: kettleListing.replace('15 tests', '14 tests') })),
    'unreadable_listing',
  );
});

test('the listing is read exactly', () => {
  const members = [...kettleMembers];
  const listed = readPytestListing(bytes(kettleListing), members);
  assert.equal(listed.outcome, 'read');
  assert.deepEqual(
    listed.outcome === 'read' && [...listed.files].map(([path, ids]) => [path, ids.length]),
    [
      ['tests/sub/test_deep.py', 1],
      ['tests/test_errors.py', 3],
      ['tests/test_kettle.py', 11],
      ['tests/test_skipped_module.py', 0],
    ],
  );
  const one = listingWith(['tests/sub/test_deep.py::test_one'], '1 test collected in 0.01s');
  assert.equal(readPytestListing(bytes(one), members).outcome, 'read');
  // From a minute on pytest adds the clock time.
  const long = listingWith(kettleIds, '15 tests collected in 75.20s (0:01:15)');
  assert.equal(readPytestListing(bytes(long), members).outcome, 'read');

  const refused = (text: string | Uint8Array, why = 'unreadable_listing') => {
    const result = readPytestListing(typeof text === 'string' ? bytes(text) : text, members);
    assert.equal(
      result.outcome === 'refused' && result.reason,
      why,
      typeof text === 'string' ? JSON.stringify(text.slice(0, 80)) : `${text.byteLength} bytes`,
    );
  };
  // Summaries of a run that is not a whole, clean collection.
  refused(listingWith(kettleIds.slice(0, 1), '1/15 tests collected (14 deselected) in 0.01s'));
  refused(listingWith(kettleIds, '15 tests collected, 1 error in 0.12s'));
  refused('\r\nno tests collected in 0.00s\r\n');
  refused('\r\nno tests collected (15 deselected) in 0.00s\r\n');
  refused(listingWith(kettleIds, '15 tests collected in 0.01s (0:00:00) extra'));
  // Counts and words that do not match the lines.
  refused(listingWith(kettleIds, '16 tests collected in 0.01s'));
  refused(listingWith(['tests/sub/test_deep.py::test_one'], '1 tests collected in 0.01s'));
  refused(listingWith(kettleIds.slice(0, 2), '2 test collected in 0.01s'));
  // Shape: endings, the empty line, other lines, encodings.
  refused(kettleListing.replace('\r\n\r\n15', '\r\n15'));
  refused(kettleListing.slice(0, -2));
  refused(kettleListing.replace('test_one\r\n', 'test_one\n'));
  refused(kettleListing.replace('test_one\r\n', 'test_one\r\r\n'));
  refused('warnings summary\r\n' + kettleListing);
  // A byte order mark makes the first node ID name no member.
  refused('﻿' + kettleListing, 'foreign_case');
  refused(
    new Uint8Array([...bytes(kettleListing.slice(0, 10)), 0xe9, ...bytes(kettleListing.slice(10))]),
  );
  refused(kettleListing.replace('test_one', 'test\u0007one'));
  refused(kettleListing.replace('test_one', 'test\u007fone'));
  // Node IDs: unique, of a member, with a name.
  refused(listingWith([...kettleIds, kettleIds[0]!]));
  refused(listingWith([...kettleIds.slice(1), 'tests/sub/test_deep.py']));
  refused(listingWith([...kettleIds.slice(1), 'tests/sub/test_deep.py::']));
  refused(listingWith([...kettleIds.slice(1), '::test_one']));
  refused(listingWith([...kettleIds.slice(1), 'tests/other.py::test_one']), 'foreign_case');
  refused(new Uint8Array(maximumListingBytes + 1));
});

test('stripMemoryAddress removes per-process Python repr addresses inside parameter brackets only', () => {
  assert.equal(
    stripMemoryAddress(
      'tests/test_parse_parameters.py::test_optimistic_encoding_detection[<function <lambda> at 0x7f0ac8a514e0>-kwargs0]',
    ),
    'tests/test_parse_parameters.py::test_optimistic_encoding_detection[<function <lambda>>-kwargs0]',
  );
  assert.equal(
    stripMemoryAddress(
      'test_bound[<bound method Parser.run of <Parser object at 0x000001A2B3C4D5E0>>-<object object at 0x104a8c3a0>]',
    ),
    'test_bound[<bound method Parser.run of <Parser object>>-<object object>]',
  );
  assert.equal(
    stripMemoryAddress('test_cell[<cell at 0x7f112233: str object at 0x7f445566>]'),
    'test_cell[<cell: str object>]',
  );
  // Outside parameter brackets or outside angle brackets, hex literals stay untouched.
  assert.equal(
    stripMemoryAddress('tests/test_a.py::test_at_0x1234'),
    'tests/test_a.py::test_at_0x1234',
  );
  assert.equal(
    stripMemoryAddress('test_plain[value at 0x7f0ac8a514e0]'),
    'test_plain[value at 0x7f0ac8a514e0]',
  );
  assert.equal(stripMemoryAddress('test_short[<item at 0x12>]'), 'test_short[<item at 0x12>]');
  assert.equal(
    stripMemoryAddress('test_cmp[a < b at 0x7f0ac8a514e0 > c]'),
    'test_cmp[a < b at 0x7f0ac8a514e0 > c]',
  );
});

test('parametrized lambda cases with changing memory addresses match by multiplicity and never drop cases', () => {
  const members = ['tests/test_lambdas.py'];
  const twoLambdasListing = listingWith([
    'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7f0ac8a514e0>]',
    'tests/test_lambdas.py::test_fn[<function <lambda> at 0x7f0ac8a51580>]',
  ]);
  const xmlLambda = (addr: string, body = '') =>
    body === ''
      ? `<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt; at ${addr}&gt;]" time="0.001" />`
      : `<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt; at ${addr}&gt;]" time="0.001">${body}</testcase>`;

  // Green: both lambdas ran with different ASLR addresses in Process 2.
  const green = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(pytestReport([xmlLambda('0x7fea611f5440'), xmlLambda('0x7fea611f54e0')])),
    exit: 0,
  });
  assert.equal(green.outcome, 'read');
  assert.deepEqual(green.cases, { total: 2, passed: 2, failed: 0, skipped: 0 });

  // Red: second lambda fails (including failed call + failed teardown on one address).
  const red = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(
      pytestReport([
        xmlLambda('0x7fea611f5440'),
        xmlLambda('0x7fea611f54e0', '<failure message="boom">err</failure>'),
        xmlLambda('0x7fea611f54e0', '<error message="teardown">err</error>'),
      ]),
    ),
    exit: 1,
  });
  assert.equal(red.outcome, 'read');
  assert.deepEqual(red.cases, { total: 2, passed: 1, failed: 1, skipped: 0 });

  // Missing one of the two lambdas is still refused as missing_case.
  const missing = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(pytestReport([xmlLambda('0x7fea611f5440')])),
    exit: 0,
  });
  assert.deepEqual(missing, { outcome: 'refused', reason: 'missing_case' });

  // A third lambda beyond the two listed is refused as foreign_case with address-free name,
  // even when another unmatched test appears later in the report; putting that other test first names it instead.
  const laterUnknown = '<testcase classname="tests.test_lambdas" name="test_later" time="0.001" />';
  const extra = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(
      pytestReport([
        xmlLambda('0x7fea611f5440'),
        xmlLambda('0x7fea611f54e0'),
        xmlLambda('0x7fea611f5580'),
      ]),
    ),
    exit: 0,
  });
  assert.deepEqual(extra, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_fn[<function <lambda>>]',
  });

  const extraBeforeLater = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(
      pytestReport([
        xmlLambda('0x7fea611f5440'),
        xmlLambda('0x7fea611f54e0'),
        xmlLambda('0x7fea611f5580', '<failure message="boom">err</failure>'),
        laterUnknown,
        xmlLambda('0x7fea611f5580', '<error message="teardown">err</error>'),
      ]),
    ),
    exit: 1,
  });
  assert.deepEqual(extraBeforeLater, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_fn[<function <lambda>>]',
  });

  const laterBeforeExtra = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(
      pytestReport([
        laterUnknown,
        xmlLambda('0x7fea611f5440'),
        xmlLambda('0x7fea611f54e0'),
        xmlLambda('0x7fea611f5580'),
      ]),
    ),
    exit: 0,
  });
  assert.deepEqual(laterBeforeExtra, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_later',
  });

  // One listed lambda with two reported plus a later unknown test still names the second lambda first.
  const oneListedExtraBeforeLater = readPytestEvidence({
    members,
    listing: bytes(
      listingWith(['tests/test_lambdas.py::test_fn[<function <lambda> at 0x7f0ac8a514e0>]']),
    ),
    report: bytes(
      pytestReport([xmlLambda('0x7fea611f5440'), xmlLambda('0x7fea611f54e0'), laterUnknown]),
    ),
    exit: 0,
  });
  assert.deepEqual(oneListedExtraBeforeLater, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_fn[<function <lambda>>]',
  });

  // Duplicate exact raw address with two passes is refused as repeated_case, never folded into 2 cases.
  const repeated = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(pytestReport([xmlLambda('0x7fea611f5440'), xmlLambda('0x7fea611f5440')])),
    exit: 0,
  });
  assert.deepEqual(repeated, { outcome: 'refused', reason: 'repeated_case' });

  // Address-bearing and literal address-free names never match each other.
  const literalVsAddr = readPytestEvidence({
    members,
    listing: bytes(twoLambdasListing),
    report: bytes(
      pytestReport([
        xmlLambda('0x7fea611f5440'),
        '<testcase classname="tests.test_lambdas" name="test_fn[&lt;function &lt;lambda&gt;&gt;]" time="0.001" />',
      ]),
    ),
    exit: 0,
  });
  assert.deepEqual(literalVsAddr, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_fn[<function <lambda>>]',
  });

  // Plain text "at 0x..." outside angle brackets is never address-folded.
  const plainAtHex = readPytestEvidence({
    members,
    listing: bytes(listingWith(['tests/test_lambdas.py::test_fn[plain at 0x111111]'])),
    report: bytes(
      pytestReport([
        '<testcase classname="tests.test_lambdas" name="test_fn[plain at 0x222222]" time="0.001" />',
      ]),
    ),
    exit: 0,
  });
  assert.deepEqual(plainAtHex, {
    outcome: 'refused',
    reason: 'foreign_case',
    firstForeign: 'tests.test_lambdas test_fn[plain at 0x222222]',
  });

  // feedparser shape: 6 lambdas in one list across 2 kwargs variants (12 cases).
  const feedListing = listingWith([
    ...['0x7f010001', '0x7f010002', '0x7f010003', '0x7f010004', '0x7f010005', '0x7f010006'].map(
      (a) => `tests/test_lambdas.py::test_opt[<function <lambda> at ${a}>-kwargs0]`,
    ),
    ...['0x7f010001', '0x7f010002', '0x7f010003', '0x7f010004', '0x7f010005', '0x7f010006'].map(
      (a) => `tests/test_lambdas.py::test_opt[<function <lambda> at ${a}>-kwargs1]`,
    ),
  ]);
  const feedReport = pytestReport([
    ...['0x7fea0001', '0x7fea0002', '0x7fea0003', '0x7fea0004', '0x7fea0005', '0x7fea0006'].map(
      (a) =>
        `<testcase classname="tests.test_lambdas" name="test_opt[&lt;function &lt;lambda&gt; at ${a}&gt;-kwargs0]" time="0.001" />`,
    ),
    ...['0x7fea0001', '0x7fea0002', '0x7fea0003', '0x7fea0004', '0x7fea0005', '0x7fea0006'].map(
      (a) =>
        `<testcase classname="tests.test_lambdas" name="test_opt[&lt;function &lt;lambda&gt; at ${a}&gt;-kwargs1]" time="0.001" />`,
    ),
  ]);
  const feedGreen = readPytestEvidence({
    members,
    listing: bytes(feedListing),
    report: bytes(feedReport),
    exit: 0,
  });
  assert.equal(feedGreen.outcome, 'read');
  assert.deepEqual(feedGreen.cases, { total: 12, passed: 12, failed: 0, skipped: 0 });

  // Deterministic exact IDs across runs: the same single case listed/reported with different
  // hex addresses produces the identical exact case ID (and unmatched `>` without `<` stays raw).
  assert.equal(
    stripMemoryAddress('test_x[value at 0x7f0ac8a514e0>]'),
    'test_x[value at 0x7f0ac8a514e0>]',
  );
  const run1 = readPytestEvidence({
    exact: true,
    members,
    listing: bytes(listingWith(['tests/test_lambdas.py::test_single[<Obj at 0x7f0ac8a514e0>]'])),
    report: bytes(
      pytestReport([
        '<testcase classname="tests.test_lambdas" name="test_single[&lt;Obj at 0x7f0ac8b99999&gt;]" time="0.001" />',
      ]),
    ),
    exit: 0,
  });
  const run2 = readPytestEvidence({
    exact: true,
    members,
    listing: bytes(listingWith(['tests/test_lambdas.py::test_single[<Obj at 0x7f0ac8c11111>]'])),
    report: bytes(
      pytestReport([
        '<testcase classname="tests.test_lambdas" name="test_single[&lt;Obj at 0x7f0ac8d22222&gt;]" time="0.001" />',
      ]),
    ),
    exit: 0,
  });
  assert.equal(run1.outcome, 'read');
  assert.equal(run2.outcome, 'read');
  assert.equal(run1.files[0]?.detail?.[0]?.id, run2.files[0]?.detail?.[0]?.id);
  assert.ok(!run1.files[0]?.detail?.[0]?.id.includes('0x7f0ac8'));
});
