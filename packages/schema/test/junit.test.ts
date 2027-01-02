import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { JUnitRefusal, maximumJUnitBytes, readJUnit } from '@temrax/schema/junit';

const bytes = (text: string) => Buffer.from(text, 'utf8');
const refusal = (code: string) => (error: unknown) =>
  error instanceof JUnitRefusal && error.code === code;
const wrap = (body: string) =>
  `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${body}\n</testsuites>\n`;
const passing = '<testcase name="toy adds" classname="test" file="toy.test.ts"/>';

// Shapes as Node 24, Vitest 4 and Playwright 1.61 write them (names and paths invented).
const nodeShape =
  wrap(`\t<testsuite name="toy suite" time="0.1" tests="4" failures="1" skipped="1" hostname="toy-host">
\t\t<testcase name="adds" time="0.1" classname="test" file="toy.test.ts"/>
\t\t<testcase name="fails" classname="test" file="toy.test.ts" failure="toy &lt;&amp;&gt; &amp;quot;q&amp;quot;">
\t\t\t<failure type="testCodeFailure" message="toy">Error: toy &lt;&amp;&gt; "q"</failure>
\t\t</testcase>
\t\t<testcase name="later" classname="test" file="toy.test.ts"><skipped type="todo" message="true"/></testcase>
\t\t<testsuite name="inner" tests="1"><testcase name="deep" classname="test" file="toy.test.ts"/></testsuite>
\t</testsuite>
\t<testcase name="top" classname="test" file="toy.test.ts"/>
\t<!-- tests 5 -->`);
const vitestShape = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites name="vitest tests" tests="2" failures="0" errors="0" time="0.01">
    <testsuite name="src/toy.test.ts" timestamp="2026-01-01T00:00:00.000Z" hostname="toy-host" tests="2">
        <testcase classname="src/toy.test.ts" name="toy suite &gt; adds" time="0.001">
        </testcase>
        <testcase classname="src/toy.test.ts" name="toy suite &gt; later" time="0">
            <skipped/>
        </testcase>
        <system-out>toy output</system-out>
    </testsuite>
</testsuites>
`;
const playwrightShape = `<testsuites id="" name="" tests="2" failures="1" skipped="0" errors="0" time="0.9">
<testsuite name="toy.spec.ts" timestamp="2026-01-01T00:00:00.000Z" hostname="toy-host" tests="2">
<testcase name="toy suite › opens" classname="toy.spec.ts" time="0.1">
<properties>
<property name="toy" value="1">
</property>
</properties>
</testcase>
<testcase name="toy suite › fails" classname="toy.spec.ts" time="0.001">
<system-out>
<![CDATA[
[[ATTACHMENT|toy-results/error-context.md]]
]]>
</system-out>
<failure message="toy" type="expect.toBe">
<![CDATA[ Error: toy <not markup> ]]>
</failure>
</testcase>
</testsuite>
</testsuites>`;

test('a report as Node writes it reads into leaf cases with their suites and outcomes', () => {
  const report = readJUnit(bytes(nodeShape));
  assert.equal(report.suites, 2);
  assert.deepEqual(
    report.cases.map((entry) => [entry.suites, entry.name, entry.file, entry.outcome]),
    [
      [['toy suite'], 'adds', 'toy.test.ts', 'passed'],
      [['toy suite'], 'fails', 'toy.test.ts', 'failed'],
      [['toy suite'], 'later', 'toy.test.ts', 'skipped'],
      [['toy suite', 'inner'], 'deep', 'toy.test.ts', 'passed'],
      [[], 'top', 'toy.test.ts', 'passed'],
    ],
  );
});

test('failure details are opt-in and keep the message separate from the body', () => {
  const xml = bytes(nodeShape);
  assert.equal('failure' in readJUnit(xml).cases[1]!, false);
  const { cases } = readJUnit(xml, { includeFailureDetails: true });
  assert.equal('failure' in cases[0]!, false);
  assert.deepEqual(cases[1]!.failure, { message: 'toy', text: 'Error: toy <&> "q"' });
});

test('reports as Vitest and Playwright write them read too', () => {
  const vitest = readJUnit(bytes(vitestShape));
  assert.deepEqual(
    vitest.cases.map((entry) => [entry.name, entry.classname, entry.outcome]),
    [
      ['toy suite > adds', 'src/toy.test.ts', 'passed'],
      ['toy suite > later', 'src/toy.test.ts', 'skipped'],
    ],
  );
  const playwright = readJUnit(bytes(playwrightShape));
  assert.deepEqual(playwright.cases[0]!.properties, [['toy', '1']]);
  assert.equal(playwright.cases[1]!.outcome, 'failed');
  assert.match(
    playwright.cases[1]!.output[0]!,
    /\[\[ATTACHMENT\|toy-results\/error-context\.md\]\]/u,
  );
});

test('a skipped case with a failure, as Node writes a failing todo test, is told apart', () => {
  const [todo] = readJUnit(
    bytes(
      wrap(
        '<testcase name="t" failure="x"><skipped type="todo" message="true"/><failure type="testCodeFailure">x</failure></testcase>',
      ),
    ),
  ).cases;
  assert.equal(todo!.outcome, 'skipped_failure');
  assert.equal(todo!.skipType, 'todo');
  const [plain] = readJUnit(bytes(wrap('<testcase name="s"><skipped/></testcase>'))).cases;
  assert.deepEqual([plain!.outcome, plain!.skipType], ['skipped', null]);
});

test('an empty report reads as no case, never as an error or a pass', () => {
  assert.deepEqual(readJUnit(bytes(wrap(''))), { suites: 0, cases: [], suiteCounts: [] });
  assert.deepEqual(readJUnit(bytes('<testsuites/>')), { suites: 0, cases: [], suiteCounts: [] });
});

// Each refusal next to its permitted twin.
const suite = (counts: string, body: string) =>
  wrap(`<testsuite name="s" ${counts}>${body}</testsuite>`);
const passingCase = '<testcase name="a"/>';
const failingCase = '<testcase name="a"><failure/></testcase>';
const skippedCase = '<testcase name="a"><skipped/></testcase>';
const pairs: readonly (readonly [string, string, string, string])[] = [
  [
    'uppercase version name in the declaration',
    '<?xml VERSION="1.0"?><testsuites/>',
    '<?xml version="1.0"?><testsuites/>',
    'invalid_xml',
  ],
  [
    'uppercase encoding name in the declaration',
    '<?xml version="1.0" ENCODING="UTF-8"?><testsuites/>',
    '<?xml version="1.0" encoding="UTF-8"?><testsuites/>',
    'invalid_xml',
  ],
  [
    'white space other than XML in the declaration',
    '<?xml version="1.0"?><testsuites/>',
    '<?xml\tversion="1.0"?><testsuites/>',
    'invalid_xml',
  ],
  [
    'suite failures without a failing case',
    suite('tests="1" failures="1"', passingCase),
    suite('tests="1" failures="0"', passingCase),
    'invalid_report',
  ],
  [
    'suite without failures holding a failing case',
    suite('tests="1" failures="0" errors="0"', failingCase),
    suite('tests="1" failures="1" errors="0"', failingCase),
    'invalid_report',
  ],
  [
    'nested failing suite not counted by its parent',
    suite(
      'tests="1" failures="0"',
      `<testsuite name="n" tests="1" failures="1">${failingCase}</testsuite>`,
    ),
    suite(
      'tests="1" failures="1"',
      `<testsuite name="n" tests="1" failures="1">${failingCase}</testsuite>`,
    ),
    'invalid_report',
  ],
  [
    'suite test count other than its children',
    suite('tests="2"', passingCase),
    suite('tests="1"', passingCase),
    'invalid_report',
  ],
  [
    'suite skip count below its skipped cases',
    suite('tests="1" skipped="0"', skippedCase),
    suite('tests="1" skipped="1"', skippedCase),
    'invalid_report',
  ],
  [
    'disabled cases',
    suite('disabled="1"', passingCase),
    suite('disabled="0"', passingCase),
    'invalid_report',
  ],
  [
    'count with a leading zero',
    suite('tests="01"', passingCase),
    suite('tests="1"', passingCase),
    'invalid_report',
  ],
  [
    'negative count',
    suite('failures="-1"', passingCase),
    suite('failures="0"', passingCase),
    'invalid_report',
  ],
  [
    'root total other than its cases',
    `<testsuites tests="2" failures="0">${passingCase}</testsuites>`,
    `<testsuites tests="1" failures="0">${passingCase}</testsuites>`,
    'invalid_report',
  ],
  [
    'root failures without a failing case',
    `<testsuites tests="1" failures="1" errors="0">${passingCase}</testsuites>`,
    `<testsuites tests="1" failures="1" errors="0">${failingCase}</testsuites>`,
    'invalid_report',
  ],
  [
    'root skip total other than its skipped cases',
    `<testsuites tests="1" skipped="0">${skippedCase}</testsuites>`,
    `<testsuites tests="1" skipped="1">${skippedCase}</testsuites>`,
    'invalid_report',
  ],
  [
    'XML version other than 1.0',
    '<?xml version="1.1"?><testsuites/>',
    '<?xml version="1.0"?><testsuites/>',
    'invalid_xml',
  ],
  [
    'encoding other than UTF-8',
    '<?xml version="1.0" encoding="latin1"?><testsuites/>',
    '<?xml version="1.0" encoding="UTF-8"?><testsuites/>',
    'invalid_xml',
  ],
  [
    'document type',
    '<!DOCTYPE x [<!ENTITY a "b">]><testsuites/>',
    '<!-- toy --><testsuites/>',
    'invalid_xml',
  ],
  ['processing instruction', wrap('<?toy x?>'), wrap('<!-- toy -->'), 'invalid_xml'],
  ['unknown element', wrap('<testrun name="x"/>'), wrap('<testsuite name="x"/>'), 'invalid_report'],
  [
    'root other than testsuites',
    '<testsuite name="x"/>',
    '<testsuites><testsuite name="x"/></testsuites>',
    'invalid_report',
  ],
  [
    'mismatched end tag',
    wrap('<testsuite name="x"></testcase>'),
    wrap('<testsuite name="x"></testsuite>'),
    'invalid_xml',
  ],
  [
    'unterminated element',
    '<testsuites><testsuite name="x">',
    '<testsuites><testsuite name="x"/></testsuites>',
    'invalid_xml',
  ],
  [
    'repeated attribute',
    wrap('<testcase name="a" name="b"/>'),
    wrap('<testcase name="a" file="b"/>'),
    'invalid_xml',
  ],
  [
    'unknown reference',
    wrap('<testcase name="a&nbsp;b"/>'),
    wrap('<testcase name="a&#xA0;b"/>'),
    'invalid_xml',
  ],
  [
    'reference to half a surrogate pair',
    wrap('<testcase name="a&#xD800;"/>'),
    wrap('<testcase name="a&#10;"/>'),
    'invalid_xml',
  ],
  [
    'unterminated reference',
    wrap('<testcase name="a &amp b"/>'),
    wrap('<testcase name="a &amp; b"/>'),
    'invalid_xml',
  ],
  [
    'markup in an attribute value',
    wrap('<testcase name="a<b"/>'),
    wrap('<testcase name="a&lt;b"/>'),
    'invalid_xml',
  ],
  [
    'text in a structural element',
    wrap('<testcase name="a">toy</testcase>'),
    wrap('<testcase name="a"> </testcase>'),
    'invalid_report',
  ],
  [
    'CDATA in a structural element',
    wrap('<testsuite name="a"><![CDATA[x]]></testsuite>'),
    wrap('<testsuite name="a"><system-out><![CDATA[x]]></system-out></testsuite>'),
    'invalid_report',
  ],
  [
    'case without a name',
    wrap('<testcase classname="a"/>'),
    wrap('<testcase name="a"/>'),
    'invalid_report',
  ],
  [
    'case with an empty name',
    wrap('<testcase name=""/>'),
    wrap('<testcase name=" "/>'),
    'invalid_report',
  ],
  ['suite without a name', wrap('<testsuite/>'), wrap('<testsuite name=""/>'), 'invalid_report'],
  [
    'error and skip on one case',
    wrap('<testcase name="a"><error/><skipped/></testcase>'),
    wrap('<testcase name="a"><error/></testcase>'),
    'invalid_report',
  ],
  [
    'two skip marks on one case',
    wrap('<testcase name="a"><skipped/><skipped/></testcase>'),
    wrap('<testcase name="a"><skipped/></testcase>'),
    'invalid_report',
  ],
  [
    'failure and error on one case',
    wrap('<testcase name="a" failure="x"><error/></testcase>'),
    wrap('<testcase name="a" failure="x"><failure/></testcase>'),
    'invalid_report',
  ],
  [
    'element inside a failure',
    wrap('<testcase name="a"><failure><skipped/></failure></testcase>'),
    wrap('<testcase name="a"><failure>x</failure></testcase>'),
    'invalid_report',
  ],
  [
    'property without a name',
    wrap('<testcase name="a"><properties><property value="1"/></properties></testcase>'),
    wrap('<testcase name="a"><properties><property name="p"/></properties></testcase>'),
    'invalid_report',
  ],
  [
    'default namespace declaration',
    '<testsuites xmlns="urn:toy"><testcase name="a"/></testsuites>',
    '<testsuites><testcase name="a"/></testsuites>',
    'invalid_xml',
  ],
  [
    'namespace declaration on a case',
    wrap('<testcase name="a" xmlns="urn:toy"/>'),
    wrap('<testcase name="a" file="urn"/>'),
    'invalid_xml',
  ],
  [
    'namespace prefix',
    wrap('<testcase:toy name="a"/>'),
    wrap('<testcase name="a"/>'),
    'invalid_xml',
  ],
  [
    'content after the root',
    '<testsuites/><testsuites/>',
    '<testsuites/>\n<!-- end -->\n',
    'invalid_xml',
  ],
  [
    'comment holding a double hyphen',
    wrap('<!-- a -- b -->'),
    wrap('<!-- a - b -->'),
    'invalid_xml',
  ],
  [
    'no XML character in text',
    wrap('<testcase name="a"><failure>x\ufffe</failure></testcase>'),
    wrap('<testcase name="a"><failure>x\t</failure></testcase>'),
    'invalid_xml',
  ],
  [
    'CDATA end in text',
    wrap('<testcase name="a"><failure>x]]>y</failure></testcase>'),
    wrap('<testcase name="a"><failure>x]]&gt;y</failure></testcase>'),
    'invalid_xml',
  ],
  ['byte order mark', '﻿<testsuites/>', '<testsuites/>', 'invalid_xml'],
  ['empty input', '', '<testsuites/>', 'invalid_xml'],
  // What only the reports of a project's own test command may hold.
  [
    'a pass in a second try',
    wrap('<testcase name="a"><flakyFailure/></testcase>'),
    wrap('<testcase name="a"/>'),
    'invalid_report',
  ],
  [
    'a failed second try',
    wrap('<testcase name="a"><rerunFailure/></testcase>'),
    wrap('<testcase name="a"/>'),
    'invalid_report',
  ],
  [
    'one suite as the root',
    '<testsuite name="s"><testcase name="a"/></testsuite>',
    wrap('<testsuite name="s"><testcase name="a"/></testsuite>'),
    'invalid_report',
  ],
];
for (const [what, refused, permitted, code] of pairs)
  test(`refuses ${what} (${code}) and reads its twin`, () => {
    assert.throws(() => readJUnit(bytes(refused)), refusal(code));
    assert.doesNotThrow(() => readJUnit(bytes(permitted)));
  });

test('refuses bytes that are not UTF-8 and reads the same text encoded right', () => {
  const invalid = Buffer.concat([
    bytes('<testsuites><testcase name="'),
    Buffer.from([0xc3, 0x28]),
    bytes('"/></testsuites>'),
  ]);
  assert.throws(() => readJUnit(invalid), refusal('invalid_xml'));
  assert.equal(
    readJUnit(bytes('<testsuites><testcase name="é"/></testsuites>')).cases[0]!.name,
    'é',
  );
});

test('refuses nesting deeper than 64 suites and reads 63', () => {
  const nest = (depth: number) =>
    '<testsuites>' +
    '<testsuite name="s">'.repeat(depth) +
    '</testsuite>'.repeat(depth) +
    '</testsuites>';
  assert.throws(() => readJUnit(bytes(nest(64))), refusal('invalid_report'));
  assert.equal(readJUnit(bytes(nest(63))).suites, 63);
});

test('refuses a report beyond 32 MiB of UTF-8 and reads one just within', () => {
  const frame = '<testsuites><testcase name="a"><system-out></system-out></testcase></testsuites>';
  const fill = (size: number) =>
    frame.replace('<system-out>', '<system-out>' + 'x'.repeat(size - frame.length));
  assert.equal(readJUnit(bytes(fill(maximumJUnitBytes))).cases.length, 1);
  assert.throws(() => readJUnit(bytes(fill(maximumJUnitBytes + 1))), refusal('invalid_report'));
});

test('each suite’s written counts are given in document order, null where absent', () => {
  const report = readJUnit(
    bytes(
      '<testsuites name="pytest tests">' +
        '<testsuite name="pytest" errors="0" failures="1" skipped="0" tests="2">' +
        '<testcase classname="a" name="one"/>' +
        '<testcase classname="a" name="two"><failure message="x"/></testcase>' +
        '</testsuite><testsuite name="other"><testcase name="three"/></testsuite></testsuites>',
    ),
  );
  assert.deepEqual(report.suiteCounts, [
    { tests: 2, failures: 1, errors: 0, skipped: 0 },
    { tests: null, failures: null, errors: null, skipped: null },
  ]);
});

test('V1.115 F4b: allowExtraSuiteTests permits testsuite tests above testcase count while still refusing fewer tests, invalid counts, or default mismatch', () => {
  const xml = bytes(
    '<testsuites name="pytest tests">' +
      '<testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5">' +
      '<testcase classname="a" name="one"/>' +
      '</testsuite></testsuites>',
  );
  assert.throws(() => readJUnit(xml), refusal('invalid_report'));
  assert.throws(() => readJUnit(xml, { allowExtraSuiteTests: false }), refusal('invalid_report'));
  const report = readJUnit(xml, { allowExtraSuiteTests: true });
  assert.equal(report.cases.length, 1);
  assert.equal(report.suiteCounts[0]?.tests, 5);

  for (const [label, invalid] of [
    [
      'tests fewer than testcase count',
      '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="0"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
    [
      'failures without failing case',
      '<testsuites><testsuite name="pytest" errors="0" failures="1" skipped="0" tests="5"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
    [
      'errors without errored case',
      '<testsuites><testsuite name="pytest" errors="1" failures="0" skipped="0" tests="5"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
    [
      'skipped above children even though <= tests',
      '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="2" tests="5"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
    [
      'skipped below skipped case',
      '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5"><testcase classname="a" name="one"><skipped/></testcase></testsuite></testsuites>',
    ],
    [
      'disabled non-zero',
      '<testsuites><testsuite name="pytest" errors="0" failures="0" skipped="0" disabled="1" tests="5"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
    [
      'root tests mismatch even with allowExtraSuiteTests',
      '<testsuites tests="5"><testsuite name="pytest" errors="0" failures="0" skipped="0" tests="5"><testcase classname="a" name="one"/></testsuite></testsuites>',
    ],
  ] as const) {
    assert.throws(
      () => readJUnit(bytes(invalid), { allowExtraSuiteTests: true }),
      refusal('invalid_report'),
      label,
    );
  }
});

test('a forbidden control reads as its picture and repairs nothing broken', () => {
  // Unicode's control pictures stand at U+2400 plus the code: NUL ␀, SOH ␁, ESC ␛.
  const report = readJUnit(
    bytes(
      wrap(
        '<testsuite name="&#27;g"><testcase name="\u001b[32ma\u0000b&#1;">' +
          '<failure message="\u001b[31mno">\u001b[0m</failure></testcase></testsuite><!-- \u001b -->',
      ),
    ),
    { includeFailureDetails: true },
  );
  const [first] = report.cases;
  assert.deepEqual(first?.suites, ['␛g']);
  assert.equal(first?.name, '␛[32ma␀b␁');
  assert.deepEqual(first?.failure, { message: '␛[31mno', text: '␛[0m' });
  // A report that only has pictures is read as it was.
  assert.equal(readJUnit(bytes(wrap('<testcase name="␛a"/>'))).cases[0]?.name, '␛a');
  for (const [broken, code] of [
    [wrap('<testcase\u001bname="a"/>'), 'invalid_xml'],
    [`${wrap(passing)}\u001b`, 'invalid_xml'],
    [wrap('<testcase name="a">\u001b</testcase>'), 'invalid_report'],
    [wrap('<testcase name="a\ufffe"/>'), 'invalid_xml'],
    // Beside a picture of the report's own, a control would make two names one.
    [wrap('<testcase name="\u001ba"/><testcase name="␛a"/>'), 'invalid_xml'],
    [wrap('<testcase name="&#27;a"/><testcase name="&#x241B;a"/>'), 'invalid_xml'],
    [wrap('<testcase name="&#27;a"/><testcase name="&#9243;a"/>'), 'invalid_xml'],
    // Cut off in the middle.
    ['<testsuites><testsuite name="\u001b[31m', 'invalid_xml'],
  ] as const)
    assert.throws(() => readJUnit(bytes(broken)), refusal(code), broken);
});
