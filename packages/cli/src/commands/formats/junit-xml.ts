// JUnit XML from any tool (`docs/design/test-commands.md`, "Reports"). Tools agree on little more
// than `testsuite`, `testcase`, `failure`, `error` and `skipped`, so this reading is tolerant about
// everything else and counts the cases itself. Whatever could hide a failure makes the file
// unreadable. The strict reader of the Node and Python runners is another one.
import { UnreadableReport, type FailureMessageSink, type ReportCase } from './types.ts';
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

function failureMessageOf(element: XmlElement): string | null {
  for (const mark of ['failure', 'error', 'rerunFailure', 'rerunError']) {
    const child = element.children.find((entry) => entry.name === mark);
    if (!child) continue;
    const messageAttr = child.attributes.get('message')?.trim() ?? '';
    const typeAttr = child.attributes.get('type')?.trim() ?? '';
    const body = child.text.trim();
    if (messageAttr && body) {
      return body.includes(messageAttr) ? body : `${messageAttr}\n${body}`;
    }
    if (body) return body;
    if (messageAttr) {
      return typeAttr && !messageAttr.includes(typeAttr)
        ? `${typeAttr}: ${messageAttr}`
        : messageAttr;
    }
    if (typeAttr) return typeAttr;
  }
  const attrFailure = element.attributes.get('failure')?.trim();
  return attrFailure ? attrFailure : null;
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
  const failed =
    ['failure', 'error', 'rerunFailure', 'rerunError'].some((mark) => marks.has(mark)) ||
    // Node writes the failure as an attribute as well.
    element.attributes.has('failure') ||
    states.some((state) => failedStates.has(state));
  const skipped = marks.has('skipped') || states.some((state) => idleStates.has(state));
  const name = element.attributes.get('name') || '(no name)';
  const group = element.attributes.get('classname');
  const id = group ? `${group} ${name}` : name;
  const message = failed && collectMessage ? failureMessageOf(element) : null;
  return {
    testCase: {
      id,
      outcome: failed ? 'failed' : skipped ? 'skipped' : 'passed',
      ...(marks.has('flakyFailure') || marks.has('flakyError') ? { flaky: true } : {}),
    },
    message,
  };
}

export function junitXml(bytes: Uint8Array, onFailure?: FailureMessageSink): readonly ReportCase[] {
  const root = readXml(bytes);
  if (root.name !== 'testsuites' && root.name !== 'testsuite')
    throw new UnreadableReport('no JUnit report');
  const cases: Case[] = [];
  const pendingMessages: [number, string][] = [];
  let contradiction = false;
  const read = (suite: XmlElement): void => {
    const first = cases.length;
    for (const child of suite.children)
      if (child.name === 'testsuite') read(child);
      else if (child.name === 'testcase') {
        const { testCase, message } = caseOf(child, onFailure !== undefined);
        const index = cases.length;
        cases.push(testCase);
        if (message !== null) pendingMessages.push([index, message]);
      } else if (results.has(child.name))
        throw new UnreadableReport(`<${child.name}> outside a case`);
      else refuseHidden(child);
    // The totals of a suite cover the cases of its inner suites as well, or fewer.
    const own = cases.slice(first);
    const failed = own.some((entry) => entry.outcome === 'failed');
    const claimed = total(suite, 'failures') + total(suite, 'errors');
    if (total(suite, 'tests') > own.length || (claimed > 0 && !failed)) contradiction = true;
    let idle =
      Math.max(...['skipped', 'disabled', 'skip', 'ignored'].map((name) => total(suite, name))) -
      own.filter((entry) => entry.outcome === 'skipped').length;
    // Skipped cases the file counts but does not mark: they did not run, so they never pass.
    for (const entry of own.reverse())
      if (idle > 0 && entry.outcome === 'passed') {
        entry.outcome = 'skipped';
        idle -= 1;
      }
  };
  read(root);
  // A red file stays red, whatever its totals say.
  if (contradiction && !cases.some((entry) => entry.outcome === 'failed'))
    throw new UnreadableReport('its totals name more than its cases show');
  if (onFailure) {
    for (const [index, message] of pendingMessages) onFailure(index, message);
  }
  return cases;
}
