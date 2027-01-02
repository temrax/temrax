// Evidence of the `node` runner: Node's own JUnit report of `node --test`, read exactly. Node writes
// a test file that registered no test (or that ended its process early) as one `<testcase>` named
// after the file, and a file whose process failed as that entry with a failure: such a file entry
// is never a case. A report that does not account for every member, or names a file outside them,
// is no result.
import { caseIdentity, type CaseDetail } from '@temrax/core/evidence';
import { realpathSync } from 'node:fs';
import { sep } from 'node:path';
import { JUnitRefusal, nativeOutcome, readJUnit, type JUnitCase } from '@temrax/schema/junit';

export interface NodeFileEvidence {
  readonly path: string;
  readonly cases: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly detail?: readonly CaseDetail[] | null;
  /** The file's process failed (load error or non-zero exit); counted as one failed case. */
  readonly fileFailed: boolean;
}
export type NodeEvidenceRefusal =
  | 'unreadable_report'
  | 'foreign_file'
  | 'missing_member'
  | 'empty_run'
  | 'inconsistent_exit'
  | 'foreign_step';
export type NodeEvidence =
  | {
      readonly outcome: 'read';
      readonly cases: {
        readonly total: number;
        readonly passed: number;
        readonly failed: number;
        readonly skipped: number;
      };
      readonly files: readonly NodeFileEvidence[];
    }
  | { readonly outcome: 'refused'; readonly reason: NodeEvidenceRefusal };

export interface NodeReport {
  /** The step's members: repository-relative POSIX paths of the test files it ran. */
  readonly members: readonly string[];
  /** The exact bytes of the report. */
  readonly report: Uint8Array;
  /** The step's exit code, `null` when it has none. */
  readonly exit: number | null;
  /** The absolute path of the checkout the step ran in, with the platform's separators. */
  readonly root: string;
  readonly exact?: boolean;
  /** The platform separator Node used in names; the adapter's own platform. */
  readonly separator?: string;
}

function stripExtended(location: string): string {
  if (location.startsWith('\\\\?\\UNC\\')) return `\\\\${location.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:\\/u.test(location)) return location.slice(4);
  return location;
}

function resolveRealRoot(root: string): string | undefined {
  try {
    return stripExtended(realpathSync.native(root));
  } catch {
    return undefined;
  }
}

/** The member a JUnit `file` attribute names, or `null` for a file outside the step. */
function memberOf(
  file: string | null,
  bases: readonly string[],
  members: ReadonlySet<string>,
): string | null {
  if (file === null) return null;
  for (const base of bases) {
    const prefix = base.endsWith(sep) ? base : base + sep;
    if (!file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length).split(sep).join('/');
    if (members.has(relative)) return relative;
  }
  return null;
}

/** Node's entry for a whole file: a top-level case named by the path Node was given. */
function isFileEntry(testcase: JUnitCase, member: string, separator: string): boolean {
  return (
    testcase.suites.length === 0 &&
    (testcase.name === member || testcase.name === member.split('/').join(separator))
  );
}

interface Tally {
  detail: CaseDetail[];
  passed: number;
  failed: number;
  skipped: number;
  entries: number;
  entryFailed: boolean;
}

function tallyCases(
  cases: readonly JUnitCase[],
  input: NodeReport,
): Map<string, Tally> | NodeEvidenceRefusal {
  const members = new Set(input.members);
  const separator = input.separator ?? sep;
  const realRoot = resolveRealRoot(input.root);
  const bases = realRoot && realRoot !== input.root ? [input.root, realRoot] : [input.root];
  const tallies = new Map<string, Tally>(
    input.members.map((member) => [
      member,
      { detail: [], passed: 0, failed: 0, skipped: 0, entries: 0, entryFailed: false },
    ]),
  );
  for (const testcase of cases) {
    const member = memberOf(testcase.file, bases, members);
    if (member === null) return 'foreign_file';
    const tally = tallies.get(member)!;
    const count = nativeOutcome('node', testcase);
    if (count === null) return 'unreadable_report';
    if (isFileEntry(testcase, member, separator)) {
      tally.entries += 1;
      // A failed file entry is the file's failure: it counts as one failed case, as Node counts
      // it; a passing file entry is no case.
      if (count !== 'passed') {
        tally.entryFailed = true;
        tally.failed += 1;
      }
    } else {
      tally[count] += 1;
      if (input.exact && testcase.name.trim()) {
        tally.detail.push({
          id: caseIdentity('node', [...testcase.suites, testcase.name]),
          outcome: count,
        });
      }
    }
  }
  return tallies;
}

/** Reads the evidence of one finished `node --test` step. */
export function readNodeEvidence(input: NodeReport): NodeEvidence {
  let cases: readonly JUnitCase[];
  try {
    cases = readJUnit(input.report).cases;
  } catch (error) {
    if (error instanceof JUnitRefusal) return { outcome: 'refused', reason: 'unreadable_report' };
    throw error;
  }
  const tallies = tallyCases(cases, input);
  if (typeof tallies === 'string') return { outcome: 'refused', reason: tallies };
  const files: NodeFileEvidence[] = [];
  let available = true;
  for (const [path, tally] of tallies) {
    const total = tally.passed + tally.failed + tally.skipped;
    if (total === 0 && tally.entries === 0) return { outcome: 'refused', reason: 'missing_member' };
    if (
      input.exact &&
      (tally.entryFailed || new Set(tally.detail.map((row) => row.id)).size !== total)
    )
      available = false;
    files.push({
      path,
      cases: total,
      passed: tally.passed,
      failed: tally.failed,
      skipped: tally.skipped,
      fileFailed: tally.entryFailed,
      ...(input.exact ? { detail: tally.detail } : {}),
    });
  }
  const sum = (key: 'passed' | 'failed' | 'skipped') =>
    files.reduce((total, file) => total + file[key], 0);
  const failed = sum('failed');
  // Node exits 1 exactly when a test or a file failed; any other pairing is not a result.
  if (input.exit !== (failed > 0 ? 1 : 0))
    return { outcome: 'refused', reason: 'inconsistent_exit' };
  const passed = sum('passed');
  const skipped = sum('skipped');
  // A run without a single case is no result (claim 18), whatever its exit code.
  if (passed + failed + skipped === 0) return { outcome: 'refused', reason: 'empty_run' };
  return {
    outcome: 'read',
    cases: { total: passed + failed + skipped, passed, failed, skipped },
    files: available ? files : files.map((file) => ({ ...file, detail: null })),
  };
}
