// The flat TRX reports written by VSTest and Microsoft.Testing.Platform. Only
// UnitTestResult records count as cases. TestDefinitions and TestEntries describe
// the same executions, and display names can repeat.
import { UnreadableReport, type FailureMessageSink, type ReportCase } from './types.ts';
import { readXml, type XmlElement } from './xml.ts';

function refuse(reason: string): never {
  throw new UnreadableReport(`TRX: ${reason}`);
}

function only(parent: XmlElement, name: string): XmlElement {
  const children = parent.children.filter((child) => child.name === name);
  if (children.length !== 1) refuse(`expected one ${name}`);
  return children[0]!;
}

// Never overlook a second result inside output, an aggregate or an extension.
// xUnit puts skip reasons in ErrorInfo and reports skips as run warnings.
function checkDetails(
  children: readonly XmlElement[],
  context: 'normal' | 'failed run' | 'case detail' = 'normal',
): void {
  for (const child of children) {
    if (/Result$|^(?:Results|ResultSummary|Counters|TestRun|InnerResults)$/u.test(child.name))
      refuse(`unexpected ${child.name}`);
    if (child.name === 'ErrorInfo' && context === 'normal') refuse('unexpected error');
    const outcome = child.attributes.get('outcome');
    // MTP also records its nonzero exit as a run error beside the failed case.
    if (child.name === 'RunInfo') {
      if (
        outcome !== 'Warning' &&
        outcome !== 'Informational' &&
        !(context === 'failed run' && outcome === 'Error')
      )
        refuse('unexpected run outcome');
    } else if (outcome !== undefined) refuse(`unexpected outcome in ${child.name}`);
    checkDetails(child.children, context);
  }
}

function trxFailureMessage(result: XmlElement): string | null {
  const output = result.children.find((child) => child.name === 'Output');
  const errorInfo = output?.children.find((child) => child.name === 'ErrorInfo');
  if (!errorInfo) return null;
  const message = errorInfo.children.find((child) => child.name === 'Message')?.text.trim() ?? '';
  const stack = errorInfo.children.find((child) => child.name === 'StackTrace')?.text.trim() ?? '';
  if (message && stack) return `${message}\n${stack}`;
  if (message) return message;
  return stack || null;
}

function resultCase(
  result: XmlElement,
  executions: Set<string>,
  collectMessage: boolean,
): { readonly testCase: ReportCase; readonly message: string | null } {
  if (result.name !== 'UnitTestResult') refuse(`unsupported result ${result.name}`);
  const execution = result.attributes.get('executionId')?.toLowerCase();
  const id = result.attributes.get('testName');
  if (
    !id?.trim() ||
    !execution ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(execution)
  )
    return refuse('missing name or invalid execution ID');
  if (executions.has(execution)) refuse('repeated execution ID');
  executions.add(execution);
  const mark = result.attributes.get('outcome');
  checkDetails(
    result.children,
    mark === 'Failed' || mark === 'NotExecuted' ? 'case detail' : 'normal',
  );
  switch (mark) {
    case 'Passed':
      return { testCase: { id, outcome: 'passed' }, message: null };
    case 'Failed':
      return {
        testCase: { id, outcome: 'failed' },
        message: collectMessage ? trxFailureMessage(result) : null,
      };
    case 'NotExecuted':
      return { testCase: { id, outcome: 'skipped' }, message: null };
    default:
      return refuse('unknown or unfinished test outcome');
  }
}

function checkSummary(summary: XmlElement, cases: readonly ReportCase[]): void {
  const counters = only(summary, 'Counters');
  const passed = cases.filter((entry) => entry.outcome === 'passed').length;
  const failed = cases.filter((entry) => entry.outcome === 'failed').length;
  const skipped = cases.length - passed - failed;
  if (summary.attributes.get('outcome') !== (failed ? 'Failed' : 'Completed'))
    refuse('summary disagrees with results');
  const expected = new Map([
    ['total', cases.length],
    ['executed', passed + failed],
    ['passed', passed],
    ['failed', failed],
  ]);
  for (const [name, count] of expected)
    if (counters.attributes.get(name) !== String(count)) refuse(`inconsistent ${name}`);
  for (const [name, value] of counters.attributes) {
    // VSTest writes zero for notExecuted even for skips. MTP counts them.
    if (
      expected.has(name) ||
      value === '0' ||
      (name === 'notExecuted' && value === String(skipped))
    )
      continue;
    refuse(`unexpected counter ${name}`);
  }
  if (counters.children.length) refuse('content in Counters');
  checkDetails(
    summary.children.filter((child) => child !== counters),
    failed ? 'failed run' : 'normal',
  );
}

export function trx(bytes: Uint8Array, onFailure?: FailureMessageSink): readonly ReportCase[] {
  const root = readXml(bytes);
  if (
    root.name !== 'TestRun' ||
    root.attributes.get('xmlns') !== 'http://microsoft.com/schemas/VisualStudio/TeamTest/2010'
  )
    refuse('expected a TestRun');
  const summary = only(root, 'ResultSummary');
  const results = root.children.filter((child) => child.name === 'Results');
  if (results.length > 1) refuse('multiple Results sections');
  if (root.attributes.has('outcome') || results[0]?.attributes.has('outcome'))
    refuse('unexpected run outcome');
  checkDetails(root.children.filter((child) => child !== summary && child !== results[0]));
  const executions = new Set<string>();
  const cases: ReportCase[] = [];
  const pendingMessages: [number, string][] = [];
  for (const result of results[0]?.children ?? []) {
    const { testCase, message } = resultCase(result, executions, onFailure !== undefined);
    const index = cases.length;
    cases.push(testCase);
    if (message !== null) pendingMessages.push([index, message]);
  }
  checkSummary(summary, cases);
  if (onFailure) {
    for (const [index, message] of pendingMessages) onFailure(index, message);
  }
  return cases;
}
