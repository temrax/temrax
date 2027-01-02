// JUnit XML from any tool (`docs/design/test-commands.md`, "Reports"). Tools agree on little more
// than `testsuite`, `testcase`, `failure`, `error` and `skipped`, so this reading is tolerant about
// everything else and counts the cases itself. Whatever could hide a failure makes the file
// unreadable. The strict reader of the Node and Python runners is another one.
import { junitOutcome } from '@temrax/schema/junit';
import {
  failureMessage,
  lastLinesBounded,
  parentCancellation,
  sanitizeLines,
} from '../failure-text.ts';
import { reportFormat, UnreadableReport, type ReportCase, type ReportReader } from './types.ts';
import { readXml, type XmlElement } from './xml.ts';

type Case = { -readonly [K in keyof ReportCase]: ReportCase[K] };

const results = new Set(['testsuites', 'testsuite', 'testcase', 'failure', 'error']);
const failedStates = new Set([
  'fail',
  'failed',
  'failure',
  'error',
  'errored',
  'broken',
  'timeout',
]);
const idleStates = new Set([
  'notrun',
  'notexecuted',
  'skip',
  'skipped',
  'disabled',
  'ignored',
  'pending',
  'suppressed',
]);

const holdsResult = (element: XmlElement): boolean =>
  results.has(element.name) || element.children.some(holdsResult);

function refuseHidden(element: XmlElement): void {
  if (element.children.some(holdsResult))
    throw new UnreadableReport(`a result inside <${element.name}>`);
}

/** A total the tool wrote, 0 when absent; anything but a decimal number refuses. */
function total(suite: XmlElement, name: string): number {
  const text = suite.attributes.get(name) ?? '0';
  if (!/^[0-9]{1,15}$/u.test(text)) throw new UnreadableReport(`the total "${name}"`);
  return Number(text);
}

// CTest puts the diagnostic in the test's output, often after a long setup log.
// Clean the whole output before choosing lines, including any withheld block.
function ctestMessage(element: XmlElement, status: string): string | null {
  const log = element.children.find((child) => child.name === 'system-out');
  if (!log?.text) return status || null;
  let output = log.text;
  if (log.lastLineCut) {
    const end = Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r'));
    output = output.slice(0, end + 1) + '[withheld]';
  }
  // CTest spells out ESC because XML cannot carry it. Use the shared ANSI cleaner.
  output = output.replaceAll('[NON-XML-CHAR-0x1B]', '\x1b');
  const lines = sanitizeLines(output);
  const at = lines.findIndex((line) =>
    /(?:^|:|\[)\s*(?:failure|error|fatal|assert(?:ion)?|expected|exception)\b/iu.test(line),
  );
  const prefix = status && status !== 'Failed' ? status + '\n' : '';
  // Keep the end within the 400 characters available even with twenty failed tests.
  const excerpt =
    at < 0
      ? lastLinesBounded(Buffer.from(output), 15, 400 - prefix.length)
      : lines.slice(at).join('\n');
  return excerpt ? prefix + excerpt : status || null;
}

function failureMessageOf(element: XmlElement): string | null {
  let ctestStatus: string | undefined;
  for (const mark of ['failure', 'error', 'rerunFailure', 'rerunError']) {
    for (const child of element.children) {
      if (child.name !== mark) continue;
      const messageAttr = child.attributes.get('message')?.trim() ?? '';
      const typeAttr = child.attributes.get('type')?.trim() ?? '';
      const body = child.text.trim();
      if (mark === 'failure' && child.attributes.get('type') === 'cancelledByParent')
        return parentCancellation(failureMessage(messageAttr, body));
      if (body) return failureMessage(messageAttr, body);
      if (
        mark === 'failure' &&
        element.attributes.get('status') === 'fail' &&
        !typeAttr &&
        /^(?:Failed|Subprocess aborted|SEGFAULT|Timeout)?$/u.test(messageAttr)
      ) {
        ctestStatus ||= messageAttr;
        continue;
      }
      if (messageAttr) {
        return typeAttr && !messageAttr.includes(typeAttr)
          ? `${typeAttr}: ${messageAttr}`
          : messageAttr;
      }
      if (typeAttr) return typeAttr;
    }
  }
  const attrFailure = element.attributes.get('failure')?.trim();
  if (attrFailure) return attrFailure;
  return ctestStatus === undefined ? null : ctestMessage(element, ctestStatus);
}

function caseOf(
  element: XmlElement,
  collectMessage: boolean,
): { readonly testCase: Case; readonly message: string | null } {
  const marks = new Set(element.children.map((child) => child.name));
  for (const child of element.children)
    if (child.name === 'testcase' || child.name === 'testsuite')
      throw new UnreadableReport('a case inside a case');
    else if (!/^(?:failure|error|rerun(?:Failure|Error)|flaky(?:Failure|Error))$/u.test(child.name))
      refuseHidden(child);
  const states = ['status', 'result'].map((name) =>
    (element.attributes.get(name) ?? '').toLowerCase().replace(/[\s_-]/gu, ''),
  );
  if (
    marks.has('rerunFailure') ||
    marks.has('rerunError') ||
    element.attributes.has('failure') ||
    states.some((state) => failedStates.has(state))
  )
    marks.add('failure');
  if (states.some((state) => idleStates.has(state))) marks.add('skipped');
  const outcome = junitOutcome(marks);
  const name = element.attributes.get('name') || '(no name)';
  const file = element.attributes.get('file')?.trim();
  const group = element.attributes.get('classname');
  const id = group ? `${group} ${name}` : name;
  const message = outcome === 'failed' && collectMessage ? failureMessageOf(element) : null;
  return {
    testCase: {
      id,
      ...(file ? { file } : {}),
      outcome,
      ...(marks.has('flakyFailure') || marks.has('flakyError') ? { flaky: true } : {}),
    },
    message,
  };
}

// Node 24 uses "test" as the class, while Node 26 can use the full suite path.
// Only Node's trailing summary distinguishes its names from ordinary table rows.
const summaryFields = [
  'tests',
  'suites',
  'pass',
  'fail',
  'cancelled',
  'skipped',
  'todo',
  'duration_ms',
];
const summaryTailBytes = 1024;

function hasNodeSummary(bytes: Uint8Array): boolean {
  const tail = new TextDecoder()
    .decode(bytes.subarray(-summaryTailBytes))
    .trimEnd()
    .split(/\r?\n/u);
  if (tail.pop()?.trim() !== '</testsuites>') return false;
  const fields = tail.slice(-summaryFields.length);
  return summaryFields.every((name, index) => {
    const match = /^<!-- ([a-z_]+) ([0-9]+(?:\.[0-9]+)?) -->$/u.exec(fields[index]?.trim() ?? '');
    return match?.[1] === name;
  });
}

function caseValues(element: XmlElement, testCase: Case, nodeReport: boolean): void {
  const values: [string, string][] = [];
  if (nodeReport) {
    const name = element.attributes.get('name') ?? '';
    const equal = name.indexOf('=');
    if (equal > 0) {
      values.push([name.slice(0, equal), name.slice(equal + 1)]);
      testCase.valueFromName = true;
    }
  }
  for (const group of element.children) {
    if (group.name !== 'properties') continue;
    for (const entry of group.children) {
      if (entry.name !== 'property') continue;
      const name = entry.attributes.get('name');
      const value = entry.attributes.get('value');
      if (name !== undefined && value !== undefined) values.push([name, value]);
    }
  }
  if (values.length) testCase.values = values;
}

export const junitXml = reportFormat((...args) => decode(false, ...args));
export const junitAnswer = reportFormat((...args) => decode(true, ...args));

function decode(
  forAnswer: boolean,
  ...[bytes, onFailure, sources, collectValues]: Parameters<ReportReader>
) {
  const root = readXml(bytes);
  if (root.name !== 'testsuites' && root.name !== 'testsuite')
    throw new UnreadableReport('no JUnit report');
  const cases: Case[] = [];
  const builtIn = collectValues === 'built-in';
  const nodeReport = !!collectValues && root.name === 'testsuites' && hasNodeSummary(bytes);
  let todoFailures = 0;
  let contradiction = false;
  // pytest 9's built-in subtests plugin counts passing `unittest.TestCase.subTest` calls in
  // `<testsuite tests="...">` without emitting extra `<testcase>` elements. Allow that only for a
  // single pytest suite whose own failure, error, skipped and disabled counts match its written
  // `<testcase>` elements exactly (matching `runner-pytest`'s counter rule).
  const singlePytestSuite = ((): XmlElement | null => {
    if (root.name === 'testsuite') {
      const hasNestedSuite = root.children.some((child) => child.name === 'testsuite');
      return !hasNestedSuite && root.attributes.get('name') === 'pytest' ? root : null;
    }
    const childSuites = root.children.filter((child) => child.name === 'testsuite');
    if (childSuites.length !== 1) return null;
    if (root.children.some((child) => child.name === 'testcase')) return null;
    const suite = childSuites[0]!;
    if (suite.children.some((child) => child.name === 'testsuite')) return null;
    // A built-in pytest report already matched its listing, including a custom junit_suite_name.
    const isPytest =
      (builtIn && suite.attributes.has('name')) ||
      root.attributes.get('name') === 'pytest tests' ||
      (!root.attributes.has('name') && suite.attributes.get('name') === 'pytest');
    return isPytest ? suite : null;
  })();
  const read = (suite: XmlElement, inherited?: string): void => {
    const file = suite.attributes.get('file') || inherited;
    const first = cases.length;
    const previousTodos = todoFailures;
    for (const child of suite.children)
      if (child.name === 'testsuite') read(child, file);
      else if (child.name === 'testcase') {
        const { testCase, message } = caseOf(child, onFailure !== undefined);
        const index = cases.length;
        // Node counts a failing todo in both totals. It cannot consume a sibling's pass.
        if (
          builtIn &&
          testCase.outcome === 'failed' &&
          child.children.some(
            (mark) => mark.name === 'skipped' && mark.attributes.get('type') === 'todo',
          ) &&
          (child.attributes.has('failure') ||
            child.children.some((mark) => mark.name === 'failure'))
        ) {
          todoFailures++;
          testCase.outcome = 'skipped';
        }
        if (collectValues && testCase.outcome === 'passed') caseValues(child, testCase, nodeReport);
        cases.push(testCase);
        if (message !== null) onFailure?.(index, message);
        // Node gives the file itself. Vitest repeats its relative path as suite and class.
        const group = child.attributes.get('classname');
        const path =
          child.attributes.get('file') ||
          file ||
          (group === suite.attributes.get('name') ? group : undefined);
        if (path) sources?.add(path);
      } else if (results.has(child.name))
        throw new UnreadableReport(`<${child.name}> outside a case`);
      else refuseHidden(child);
    // The totals of a suite cover the cases of its inner suites as well, or fewer.
    const own = cases.slice(first);
    const failed = todoFailures > previousTodos || own.some((entry) => entry.outcome === 'failed');
    const markedFailed = own.filter((entry) => entry.outcome === 'failed').length;
    const markedSkipped = own.filter((entry) => entry.outcome === 'skipped').length;
    const claimed = total(suite, 'failures') + total(suite, 'errors');
    const tests = total(suite, 'tests');
    const allowPytestSubtests =
      suite === singlePytestSuite &&
      own.some((entry) => entry.outcome !== 'skipped') &&
      suite.attributes.has('tests') &&
      suite.attributes.has('failures') &&
      suite.attributes.has('errors') &&
      suite.attributes.has('skipped') &&
      claimed === markedFailed &&
      total(suite, 'skipped') === markedSkipped &&
      total(suite, 'disabled') === 0 &&
      total(suite, 'skip') === 0 &&
      total(suite, 'ignored') === 0;
    if (
      (tests > own.length && !allowPytestSubtests) ||
      (suite === singlePytestSuite && suite.attributes.has('tests') && tests < own.length) ||
      (claimed > 0 && !failed)
    )
      contradiction = true;
    // Mocha xunit writes a failed hook as an extra case and subtracts it from skipped.
    // Only the local answer may show it. The evidence reader still refuses the report.
    const failedHook =
      forAnswer &&
      suite === root &&
      root.name === 'testsuite' &&
      suite.attributes.get('skipped') === '-1' &&
      suite.attributes.has('tests') &&
      tests + 1 === own.length &&
      markedFailed > 0 &&
      claimed === markedFailed;
    let idle =
      Math.max(
        failedHook ? 0 : total(suite, 'skipped'),
        total(suite, 'disabled'),
        total(suite, 'skip'),
        total(suite, 'ignored'),
      ) - markedSkipped;
    if (idle <= 0) return;
    // The total tells us how many cases to skip, but not which values came from a pass.
    for (const entry of own.reverse()) {
      if (entry.outcome !== 'passed') continue;
      delete entry.values;
      delete entry.valueFromName;
      if (idle > 0) {
        entry.outcome = 'skipped';
        idle -= 1;
      }
    }
  };
  read(root);
  // A red file stays red, whatever its totals say.
  if (contradiction && !cases.some((entry) => entry.outcome === 'failed'))
    throw new UnreadableReport('its totals name more than its cases show');
  return cases;
}
