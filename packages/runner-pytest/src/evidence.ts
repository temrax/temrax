// Evidence of the `pytest` runner: pytest's JUnit report, read exactly against the listing the core
// ran before the step. pytest writes each case as `classname` and `name` derived from its node ID
// (`mangle_test_address`: the path with `/` as `.` and `.py` dropped, then the class names, the
// last name with its parameters), so every listed case has one expected pair, and the report must
// account for exactly the listed cases. A file pytest could not collect is an entry with an empty
// `classname` named after the file: never a case. Members whose dotted names pytest could write
// alike are refused before any case is attributed.
import { caseIdentity, type CaseDetail } from '@temrax/core/evidence';
import { sep } from 'node:path';
import { JUnitRefusal, readJUnit, type JUnitCase, type JUnitReport } from '@temrax/schema/junit';
import { readPytestListing } from './listing.ts';

export interface PytestFileEvidence {
  readonly detail?: readonly CaseDetail[];
  readonly path: string;
  readonly cases: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
}
export type PytestEvidenceRefusal =
  | 'missing_listing'
  | 'unreadable_listing'
  | 'unreadable_report'
  | 'inconsistent_report'
  | 'ambiguous_case'
  | 'foreign_case'
  | 'missing_case'
  | 'repeated_case'
  | 'collection_error'
  | 'empty_run'
  | 'inconsistent_exit'
  | 'foreign_step';
export type PytestEvidence =
  | {
      readonly outcome: 'read';
      readonly cases: {
        readonly total: number;
        readonly passed: number;
        readonly failed: number;
        readonly skipped: number;
      };
      readonly files: readonly PytestFileEvidence[];
    }
  | { readonly outcome: 'refused'; readonly reason: PytestEvidenceRefusal };

export interface PytestReport {
  readonly exact?: boolean;
  /** The step's members: repository-relative POSIX paths of its candidate test files. */
  readonly members: readonly string[];
  /** The exact bytes of the JUnit report. */
  readonly report: Uint8Array;
  /** The exact bytes of the step's listing report, `null` when there is none. */
  readonly listing: Uint8Array | null;
  /** The step's exit code, `null` when it has none. */
  readonly exit: number | null;
  /** The platform separator pytest wrote in `file` attributes; the adapter's own platform. */
  readonly separator?: string;
}

/** The `classname` and `name` pytest writes for a node ID (pytest 9's `mangle_test_address`). */
export function junitIdentity(nodeId: string): { classname: string; name: string } {
  const separator = nodeId.indexOf('::');
  const path = separator < 0 ? nodeId : nodeId.slice(0, separator);
  const names = [path.split('/').join('.').replace(/\.py$/u, '')];
  if (separator >= 0) {
    const tail = nodeId.slice(separator + 2);
    const bracket = tail.indexOf('[');
    names.push(...(bracket < 0 ? tail : tail.slice(0, bracket)).split('::'));
    if (bracket >= 0) {
      const params = tail.slice(bracket + 1);
      names[names.length - 1] += `[${params.endsWith(']') ? params.slice(0, -1) : params}]`;
    }
  }
  return { classname: names.slice(0, -1).join('.'), name: names.at(-1)! };
}

/**
 * Whether pytest could write a case of one member like a case of another: their dotted names are
 * equal, or one continues the other after a `.` (a case's classname is its file's dotted name,
 * followed by its class names). Such members cannot be told apart in a report.
 */
export function membersCollide(members: readonly string[]): boolean {
  const dotted = members.map((member) => junitIdentity(member).name);
  const names = new Set(dotted);
  if (names.size !== dotted.length) return true;
  return dotted.some((name) => {
    const parts = name.split('.');
    for (let end = 1; end < parts.length; end += 1)
      if (names.has(parts.slice(0, end).join('.'))) return true;
    return false;
  });
}

const keyOf = (classname: string, name: string) => JSON.stringify([classname, name]);

/** Each listed ID must resolve to a distinct JUnit entry, even before an omission. */
export function listedPairs(cases: readonly string[]) {
  const listed = new Map<string, string>();
  for (const nodeId of cases) {
    const { classname, name } = junitIdentity(nodeId);
    const key = keyOf(classname, name);
    if (listed.has(key)) return null;
    listed.set(key, nodeId);
  }
  return listed;
}

type Count = 'passed' | 'failed' | 'skipped';

/** What one written case counts as; `null` for a mark pytest does not write for a case. */
function countOf(testcase: JUnitCase): Count | null {
  switch (testcase.outcome) {
    case 'passed':
      return 'passed';
    case 'failed':
    case 'errored':
      return 'failed';
    case 'skipped':
      return testcase.skipType === 'pytest.skip' || testcase.skipType === 'pytest.xfail'
        ? 'skipped'
        : null;
    case 'skipped_failure':
      return null;
  }
}

/** One listed case's written entries: one, or a failed call followed by a failed teardown. */
function caseCount(entries: readonly JUnitCase[]): Count | PytestEvidenceRefusal {
  if (entries.length === 0) return 'missing_case';
  if (entries.length === 2) {
    const [call, teardown] = entries;
    return call!.outcome === 'failed' && teardown!.outcome === 'errored'
      ? 'failed'
      : 'repeated_case';
  }
  if (entries.length > 2) return 'repeated_case';
  return countOf(entries[0]!) ?? 'unreadable_report';
}

/**
 * pytest writes one suite holding every case, with its counts: `failures`, `errors` and `skipped`
 * match the marked entries exactly, while `tests` is at least the written `<testcase>` count
 * (pytest 9's built-in subtests plugin increments `tests` for passing `unittest.TestCase.subTest`
 * calls without emitting extra `<testcase>` elements; missing or extra cases are still caught by
 * exact matching against the listing).
 */
function countsAgree(report: JUnitReport): boolean {
  if (report.suites !== 1 || report.cases.some((testcase) => testcase.suites.length !== 1))
    return false;
  const [counts] = report.suiteCounts;
  const marked = (outcome: JUnitCase['outcome']) =>
    report.cases.filter((testcase) => testcase.outcome === outcome).length;
  return (
    counts !== undefined &&
    counts.tests !== null &&
    counts.tests >= report.cases.length &&
    counts.failures === marked('failed') &&
    counts.errors === marked('errored') &&
    counts.skipped === marked('skipped')
  );
}

function refused(reason: PytestEvidenceRefusal): PytestEvidence {
  return { outcome: 'refused', reason };
}

/** Reads the evidence of one finished pytest step against its listing. */
export function readPytestEvidence(input: PytestReport): PytestEvidence {
  if (input.listing === null) return refused('missing_listing');
  if (membersCollide(input.members)) return refused('ambiguous_case');
  const listing = readPytestListing(input.listing, input.members);
  if (listing.outcome === 'refused') return refused('unreadable_listing');
  let report: JUnitReport;
  try {
    report = readJUnit(input.report, { allowExtraSuiteTests: true });
  } catch (error) {
    if (error instanceof JUnitRefusal) return refused('unreadable_report');
    throw error;
  }
  if (!countsAgree(report)) return refused('inconsistent_report');
  const separator = input.separator ?? sep;
  // Where pytest names a case's file (family xunit1), it must be the member the case belongs to;
  // pytest writes it with the platform's separator, a file entry's with `/`.
  const fileAgrees = (testcase: JUnitCase, member: string) =>
    testcase.file === null ||
    testcase.file === member ||
    testcase.file === member.split('/').join(separator);
  // Each listed case's expected pair, and each member's file entry, must name one thing.
  const listed = listedPairs(listing.cases);
  if (!listed) return refused('ambiguous_case');
  const entries = new Map(
    input.members.map((member) => [keyOf('', junitIdentity(member).name), member] as const),
  );
  const reported = new Map<string, JUnitCase[]>(listing.cases.map((nodeId) => [nodeId, []]));
  const entered = new Set<string>();
  for (const testcase of report.cases) {
    const key = keyOf(testcase.classname ?? '', testcase.name);
    const nodeId = listed.get(key);
    if (nodeId !== undefined) {
      if (!fileAgrees(testcase, nodeId.slice(0, nodeId.indexOf('::'))))
        return refused('foreign_case');
      reported.get(nodeId)!.push(testcase);
      continue;
    }
    // Not a listed case: only pytest's entry for a member's file, once, may stand here.
    const member = testcase.classname === '' ? entries.get(key) : undefined;
    if (member === undefined || !fileAgrees(testcase, member)) return refused('foreign_case');
    if (entered.has(member)) return refused('repeated_case');
    entered.add(member);
    if (testcase.outcome === 'errored') return refused('collection_error');
    // A module skipped while being collected: its file has no case, so none of it may be listed.
    if (testcase.outcome !== 'skipped' || testcase.skipType !== null)
      return refused('unreadable_report');
    if (listing.files.get(member)!.length > 0) return refused('inconsistent_report');
  }
  const files: PytestFileEvidence[] = [];
  for (const [path, nodeIds] of listing.files) {
    const detail: CaseDetail[] = [];
    const tally = { passed: 0, failed: 0, skipped: 0 };
    for (const nodeId of nodeIds) {
      const count = caseCount(reported.get(nodeId)!);
      if (count !== 'passed' && count !== 'failed' && count !== 'skipped') return refused(count);
      tally[count] += 1;
      if (input.exact) detail.push({ id: caseIdentity('pytest', [nodeId]), outcome: count });
    }
    files.push({ path, cases: nodeIds.length, ...tally, ...(input.exact ? { detail } : {}) });
  }
  const sum = (key: Count) => files.reduce((total, file) => total + file[key], 0);
  const passed = sum('passed');
  const failed = sum('failed');
  const skipped = sum('skipped');
  const total = passed + failed + skipped;
  if (total === 0) return refused('empty_run');
  // pytest exits 1 when a case failed and 0 when none did; anything else is not a result.
  if (input.exit !== (failed > 0 ? 1 : 0)) return refused('inconsistent_exit');
  return { outcome: 'read', cases: { total, passed, failed, skipped }, files };
}
