// Jest's native `--json` report. It counts individual assertions and suite-level failures
// (compile errors, top-level throws, worker exits) where Jest writes `status: "failed"` with an
// empty `assertionResults` list. Whatever could hide a failure refuses as `UnreadableReport`.
// The base decides green and red, never this reader.
import { reportFormat, UnreadableReport, type ReportCase } from './types.ts';

const suiteStatuses = new Set(['passed', 'failed', 'skipped', 'focused']);
const skippedStatuses = new Set(['pending', 'todo', 'skipped', 'disabled']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(record: Record<string, unknown>, field: string, optional = false): number {
  const value = record[field];
  if (value === undefined && optional) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new UnreadableReport(`invalid "${field}" count`);
  return value;
}

function assertionCase(
  entry: unknown,
  collectMessage: boolean,
): {
  readonly testCase: ReportCase;
  readonly kind: 'passed' | 'failed' | 'pending' | 'todo';
  readonly message: string | null;
} {
  if (!isRecord(entry)) throw new UnreadableReport('assertion entry is not an object');
  const { title, ancestorTitles, status, invocations, retryReasons, failureMessages } = entry;
  if (
    typeof title !== 'string' ||
    !Array.isArray(ancestorTitles) ||
    !ancestorTitles.every((part) => typeof part === 'string') ||
    typeof status !== 'string'
  )
    throw new UnreadableReport('assertion entry is missing required fields');
  if (
    invocations !== undefined &&
    (typeof invocations !== 'number' || !Number.isSafeInteger(invocations) || invocations < 0)
  )
    throw new UnreadableReport('invalid assertion "invocations"');
  if (retryReasons !== undefined && !Array.isArray(retryReasons))
    throw new UnreadableReport('invalid assertion "retryReasons"');
  if (failureMessages !== undefined && !Array.isArray(failureMessages))
    throw new UnreadableReport('invalid assertion "failureMessages"');

  const id = [...(ancestorTitles as string[]), title].filter(Boolean).join(' > ') || '(no name)';
  if (status === 'failed') {
    let message: string | null = null;
    if (collectMessage && Array.isArray(failureMessages)) {
      const text = failureMessages
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .join('\n')
        .trim();
      if (text.length > 0) message = text;
    }
    return { testCase: { id, outcome: 'failed' }, kind: 'failed', message };
  }
  if (skippedStatuses.has(status))
    return {
      testCase: { id, outcome: 'skipped' },
      kind: status === 'todo' ? 'todo' : 'pending',
      message: null,
    };
  if (status !== 'passed') throw new UnreadableReport(`unknown assertion status "${status}"`);
  if (invocations === 0) throw new UnreadableReport('passed assertion with zero invocations');
  const flaky =
    (invocations !== undefined && invocations > 1) ||
    (retryReasons !== undefined && retryReasons.length > 0) ||
    (failureMessages !== undefined && failureMessages.length > 0);
  return {
    testCase: flaky ? { id, outcome: 'passed', flaky: true } : { id, outcome: 'passed' },
    kind: 'passed',
    message: null,
  };
}

function suiteLabel(name: string): string {
  const leaf = name
    .trim()
    .split(/[\\/]/u)
    .filter((segment) => segment.length > 0)
    .at(-1);
  return leaf ?? '(failed test suite)';
}

function snapshotFailed(value: unknown): boolean {
  if (value === undefined) return false;
  if (!isRecord(value)) throw new UnreadableReport('invalid "snapshot" object');
  if (value['failure'] !== undefined && typeof value['failure'] !== 'boolean')
    throw new UnreadableReport('invalid "snapshot.failure"');
  const unmatched = count(value, 'unmatched', true);
  const unchecked = count(value, 'unchecked', true);
  return value['failure'] === true || unmatched > 0 || unchecked > 0;
}

export const jestJson = reportFormat((bytes, onFailure, sources) => {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new UnreadableReport('invalid UTF-8');
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new UnreadableReport('invalid JSON');
  }
  if (!isRecord(document)) throw new UnreadableReport('no Jest JSON report');
  if (typeof document['success'] !== 'boolean') throw new UnreadableReport('missing "success"');
  if (document['wasInterrupted'] !== undefined && typeof document['wasInterrupted'] !== 'boolean')
    throw new UnreadableReport('invalid "wasInterrupted"');
  const suites = document['testResults'];
  if (!Array.isArray(suites)) throw new UnreadableReport('missing "testResults"');

  const totalSuites = count(document, 'numTotalTestSuites');
  const passedSuites = count(document, 'numPassedTestSuites');
  const failedSuites = count(document, 'numFailedTestSuites');
  const pendingSuites = count(document, 'numPendingTestSuites');
  const runtimeErrorSuites = count(document, 'numRuntimeErrorTestSuites', true);
  const totalTests = count(document, 'numTotalTests');
  const passedTests = count(document, 'numPassedTests');
  const failedTests = count(document, 'numFailedTests');
  const pendingTests = count(document, 'numPendingTests');
  const todoTests = count(document, 'numTodoTests');
  const hasSnapshotFailure = snapshotFailed(document['snapshot']);

  const cases: ReportCase[] = [];
  let assertions = 0;
  let passed = 0;
  let pending = 0;
  let todo = 0;
  let skippedSuitePending = 0;
  let passedSuiteCount = 0;
  let skippedSuiteCount = 0;
  let skippedSuiteHasPassed = false;

  for (const suite of suites) {
    if (
      !isRecord(suite) ||
      typeof suite['name'] !== 'string' ||
      typeof suite['status'] !== 'string' ||
      !suiteStatuses.has(suite['status']) ||
      !Array.isArray(suite['assertionResults'])
    )
      throw new UnreadableReport('invalid suite entry in "testResults"');

    if (suite['status'] === 'skipped') skippedSuiteCount += 1;
    else if (suite['status'] === 'passed' || suite['status'] === 'focused') passedSuiteCount += 1;

    // Only the detailed read attaches file names. Worktree checks collect sources separately.
    const file = onFailure ? suite['name'].trim() : '';
    const first = cases.length;
    let suiteHasFailure = false;
    for (const assertion of suite['assertionResults']) {
      const { testCase, kind, message } = assertionCase(assertion, onFailure !== undefined);
      const index = cases.length;
      cases.push(file ? { ...testCase, file } : testCase);
      if (message !== null) onFailure?.(index, message);
      assertions += 1;
      if (kind === 'passed') {
        passed += 1;
        if (suite['status'] === 'skipped') skippedSuiteHasPassed = true;
      } else if (kind === 'pending') {
        pending += 1;
        if (suite['status'] === 'skipped') skippedSuitePending += 1;
      } else if (kind === 'todo') {
        todo += 1;
      } else {
        suiteHasFailure = true;
      }
    }
    // Compile errors, top-level throws and worker exits fail the suite with zero assertion entries.
    if (suite['status'] === 'failed' && !suiteHasFailure) {
      const id = suiteLabel(suite['name']);
      const index = cases.length;
      cases.push({ id, outcome: 'failed', ...(file ? { file } : {}) });
      if (onFailure && typeof suite['message'] === 'string' && suite['message'].trim().length > 0) {
        onFailure(index, suite['message'].trim());
      }
    }
    if (cases.length > first) sources?.add(suite['name']);
  }

  const runFailed =
    !document['success'] ||
    document['wasInterrupted'] === true ||
    failedSuites > 0 ||
    runtimeErrorSuites > 0 ||
    failedTests > 0 ||
    hasSnapshotFailure;
  if (runFailed && !cases.some((entry) => entry.outcome === 'failed'))
    cases.push({ id: '(jest run failed)', outcome: 'failed' });

  // A red file stays red, whatever its summary counts say. Otherwise contradictions refuse.
  if (!cases.some((entry) => entry.outcome === 'failed')) {
    if (skippedSuiteHasPassed)
      throw new UnreadableReport('skipped test suite contains passing assertions');
    // Jest 30 runners such as jest-runner-eslint omit skipped-suite assertions from
    // numTotalTests and numPendingTests while still recording them in assertionResults.
    const countsAgree =
      (totalTests === assertions && pendingTests === pending) ||
      (skippedSuitePending > 0 &&
        totalTests === assertions - skippedSuitePending &&
        pendingTests === pending - skippedSuitePending);
    if (
      totalSuites !== suites.length ||
      passedSuites !== passedSuiteCount ||
      pendingSuites !== skippedSuiteCount ||
      !countsAgree ||
      passedTests !== passed ||
      todoTests !== todo
    )
      throw new UnreadableReport('its totals disagree with its test results');
  }

  return cases;
});
