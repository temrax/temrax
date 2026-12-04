// The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` with Vitest's own JUnit
// reporter, its executable cases listed before the run by `vitest list --json`. It runs inside a
// stack adapter's process; the entry layer composes it, and its answers reach the core only
// through the stack protocol.
//
// Vitest's configuration is code, which the adapter never runs. The runner offers the files
// Vitest's default pattern finds as candidates; Vitest itself, through the listing the core runs
// before the step, says which of them it runs, and the step's report must agree with that listing.
import { globSync } from 'node:fs';
import { relative, sep } from 'node:path';
import type {
  InventoryFile,
  Qualification,
  RunnerEvidence,
  RunnerPlugin,
  StepDraft,
} from '@temrax/core/evidence';
import { dependsOn, findPackageBin, readProjectManifest } from '@temrax/core/project-files';
import { JUnitRefusal, readJUnit } from '@temrax/schema/junit';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';

export const vitestRunnerName = 'vitest';
export const vitestRunnerVersion = 1;
export const vitestTestKind = 'vitest';
/** Vitest's own default include and exclude (read from the installed Vitest 4). */
export const vitestInclude = '**/*.{test,spec}.?(c|m)[jt]s?(x)';
export const vitestExclude: readonly string[] = ['**/node_modules/**', '**/.git/**'];

export type VitestRefusalCode =
  | 'unreadable_report'
  | 'unreadable_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
  | 'inconsistent_exit';
export class VitestReportRefusal extends Error {
  readonly code: VitestRefusalCode;
  constructor(code: VitestRefusalCode) {
    super(code);
    this.name = 'VitestReportRefusal';
    this.code = code;
  }
}

export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown' };
export interface RunnerObligation {
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
}
export interface VitestRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  readonly reportsOnStdout: boolean;
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
  read(input: {
    readonly report: Uint8Array;
    readonly listing: Uint8Array | null;
    readonly step: StepBody;
    readonly exit: number | null;
  }): RunnerEvidence;
}
export interface VitestRunnerOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
}

/** Whether Vitest reads `member` as a file filter, not as an option. */
export function isLiteralMember(member: string): boolean {
  return !member.startsWith('-');
}

/** `vitest run --reporter=junit --outputFile.junit=<report> --retry=0 <members…>`. */
export function vitestTestCommand(
  launcher: string,
  members: readonly string[],
  report: string,
): StepCommand {
  return {
    tool: 'node',
    args: [
      launcher,
      'run',
      '--reporter=junit',
      `--outputFile.junit=${report}`,
      '--retry=0',
      ...members,
    ],
    cwd: '.',
  };
}

/** `vitest list --json=<report> <members…>`: the executable cases, without running them. */
export function vitestListing(
  launcher: string,
  members: readonly string[],
  report: string,
): Listing {
  return {
    tool: 'node',
    args: [launcher, 'list', `--json=${report}`, ...members],
    cwd: '.',
    report,
    stdout: false,
  };
}

function sameCommand(actual: StepCommand, expected: StepCommand): boolean {
  return (
    actual.tool === expected.tool &&
    actual.cwd === expected.cwd &&
    actual.args.length === expected.args.length &&
    actual.args.every((argument, index) => argument === expected.args[index])
  );
}

/** The listed cases per file: Vitest's `list --json` answer, an array of `{ name, file }`. */
function readListing(bytes: Uint8Array, root: string): ReadonlyMap<string, number> {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new VitestReportRefusal('unreadable_listing');
  }
  if (!Array.isArray(document)) throw new VitestReportRefusal('unreadable_listing');
  const counts = new Map<string, number>();
  for (const entry of document) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry) ||
      Object.keys(entry).some((key) => key !== 'name' && key !== 'file' && key !== 'projectName') ||
      typeof entry.name !== 'string' ||
      typeof entry.file !== 'string'
    )
      throw new VitestReportRefusal('unreadable_listing');
    const file = relative(root, entry.file.split('/').join(sep)).split(sep).join('/');
    counts.set(file, (counts.get(file) ?? 0) + 1);
  }
  return counts;
}

interface FileTally {
  cases: number;
  failed: number;
  skipped: number;
}

/**
 * Vitest's JUnit report: one `<testsuite>` per file named by its path relative to the root, each
 * case's `classname` that path. Every case must come from a member; the report must agree with the
 * listing (a listed file appears; a file with an active case is listed; per file, the cases that ran
 * are at most the listed ones and the listed ones at most the reported ones); the exit code must be
 * 1 exactly when a case failed.
 */
export function readVitestEvidence(input: {
  readonly report: Uint8Array;
  readonly listing: Uint8Array | null;
  readonly step: StepBody;
  readonly exit: number | null;
  readonly root: string;
}): RunnerEvidence {
  if (input.listing === null) throw new VitestReportRefusal('missing_listing');
  const listed = readListing(input.listing, input.root);
  const members = new Set(input.step.members);
  for (const file of listed.keys())
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
  let cases;
  try {
    cases = readJUnit(input.report).cases;
  } catch (error) {
    if (error instanceof JUnitRefusal) throw new VitestReportRefusal('unreadable_report');
    throw error;
  }
  const tallies = new Map<string, FileTally>();
  for (const testcase of cases) {
    const file = testcase.classname;
    if (file === null || testcase.suites.length !== 1 || testcase.suites[0] !== file)
      throw new VitestReportRefusal('unreadable_report');
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
    if (testcase.outcome === 'skipped_failure') throw new VitestReportRefusal('unreadable_report');
    const tally = tallies.get(file) ?? { cases: 0, failed: 0, skipped: 0 };
    tally.cases += 1;
    if (testcase.outcome === 'failed' || testcase.outcome === 'errored') tally.failed += 1;
    if (testcase.outcome === 'skipped') tally.skipped += 1;
    tallies.set(file, tally);
  }
  for (const [file, count] of listed) {
    const tally = tallies.get(file);
    if (tally === undefined || tally.cases - tally.skipped > count || count > tally.cases)
      throw new VitestReportRefusal('listing_mismatch');
  }
  // A file the listing did not name may only fail (as a file without a test does), never pass.
  for (const [file, tally] of tallies)
    if (!listed.has(file) && tally.cases - tally.skipped - tally.failed > 0)
      throw new VitestReportRefusal('listing_mismatch');
  const files = [...tallies]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, tally]) => ({
      path,
      testKind: vitestTestKind,
      cases: tally.cases,
      failed: tally.failed,
    }));
  const total = files.reduce((sum, file) => sum + file.cases, 0);
  const failed = files.reduce((sum, file) => sum + file.failed, 0);
  const skipped = [...tallies.values()].reduce((sum, tally) => sum + tally.skipped, 0);
  if (input.exit !== (failed > 0 ? 1 : 0)) throw new VitestReportRefusal('inconsistent_exit');
  return {
    cases: { total, passed: total - failed - skipped, failed, skipped },
    files,
    fingerprint: null,
    images: [],
  };
}

export function vitestRunner(options: VitestRunnerOptions): VitestRunner {
  const { root } = options;
  const launcher = (): string | null => {
    const found = findPackageBin(root, 'vitest', 'vitest');
    return found.outcome === 'found' ? found.launcher : null;
  };
  // Steps are proposed only for a project whose tests were found, so the launcher is there.
  const requiredLauncher = (): string => {
    const path = launcher();
    if (path === null) throw new VitestReportRefusal('foreign_step');
    return path;
  };
  const expected = (step: StepDraft): StepCommand | null => {
    const path = launcher();
    if (path === null || step.outputs.length !== 1) return null;
    return vitestTestCommand(path, step.members, step.outputs[0]!);
  };
  const ownStep = (step: StepDraft): boolean => {
    if (
      step.class !== 'test' ||
      step.runner !== vitestRunnerName ||
      step.testKind !== vitestTestKind
    )
      return false;
    if (step.members.length === 0 || !step.members.every(isLiteralMember) || step.needs.window)
      return false;
    const command = expected(step);
    return command !== null && sameCommand(step.command, command);
  };
  const runner: VitestRunner = {
    runner: vitestRunnerName,
    runnerVersion: vitestRunnerVersion,
    testKind: vitestTestKind,
    tests(): RunnerTests {
      const manifest = readProjectManifest(root);
      if (manifest === null) return { outcome: 'unknown' };
      const uses = dependsOn(manifest, 'vitest');
      if (uses === null) return { outcome: 'unknown' };
      if (!uses) return { outcome: 'found', files: [], definite: true };
      if (launcher() === null) return { outcome: 'unknown' };
      const files = [
        ...new Set(
          globSync(vitestInclude, { cwd: root, exclude: [...vitestExclude] }).map((file) =>
            file.split(sep).join('/'),
          ),
        ),
      ].sort();
      if (!files.every(isLiteralMember)) return { outcome: 'unknown' };
      return { outcome: 'found', files, definite: false };
    },
    obligations: (members) => [{ name: '', members, capture: false }],
    command(obligation, report) {
      return vitestTestCommand(requiredLauncher(), obligation.members, report);
    },
    reportsOnStdout: false,
    listing(obligation, report) {
      return vitestListing(requiredLauncher(), obligation.members, report);
    },
    inventory(report, step) {
      const listed = readListing(report, root);
      const members = new Set(step.members);
      for (const file of listed.keys())
        if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
      return [...listed]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, cases]) => ({ path, testKind: vitestTestKind, cases }));
    },
    qualify(step): Qualification {
      // Vitest captures no image: an image obligation is never this runner's.
      if (step.needs.capture) return { outcome: 'blocked', reason: 'capture_unproven' };
      return ownStep(step)
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' };
    },
    read(input) {
      if (!ownStep(input.step)) throw new VitestReportRefusal('foreign_step');
      return readVitestEvidence({ ...input, root });
    },
    evidence(report, step, exit) {
      return runner.read({ report, listing: null, step, exit });
    },
  };
  return Object.freeze(runner);
}
