// The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` with Vitest's own JUnit
// reporter, its executable cases listed before the run by `vitest list --json`. It runs inside a
// stack adapter's process; the entry layer composes it, and its answers reach the core only
// through the stack protocol.
//
// Vitest's configuration is code, which the adapter never runs. The runner offers the files
// Vitest's default pattern finds as candidates; every step runs the whole suite as Vitest's own
// configuration selects it, naming no file, so the listing the core runs before the step says
// which files and cases run (each file must be one of the candidates the runner owns), and the
// step's report must agree with that listing case by case.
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
  | 'unreadable_results'
  | 'unreadable_listing'
  | 'empty_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
  | 'results_mismatch'
  | 'retried_case'
  | 'empty_run'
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
  readonly wholeSuite: boolean;
  readonly reportExtension: string;
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  outputs(report: string): readonly string[];
  readonly reportsOnStdout: boolean;
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
  read(input: {
    readonly report: Uint8Array;
    readonly outputs: readonly Uint8Array[];
    readonly listing: Uint8Array | null;
    readonly step: StepBody;
    readonly exit: number | null;
  }): RunnerEvidence;
}
export interface VitestRunnerOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
}

/** Where Vitest's JSON results go next to the JUnit report: the same name, `.results.json`. */
export function resultsPath(report: string): string {
  return `${report.replace(/\.xml$/u, '')}.results.json`;
}

/**
 * `vitest run --reporter=junit --reporter=json --outputFile.junit=<report>
 * --outputFile.json=<results> --retry=0 --allowOnly=false`: the whole suite, the JUnit report and
 * the JSON results, which show a case that passed only on a retry it set itself.
 */
export function vitestTestCommand(launcher: string, report: string): StepCommand {
  return {
    tool: 'node',
    args: [
      launcher,
      'run',
      '--reporter=junit',
      '--reporter=json',
      `--outputFile.junit=${report}`,
      `--outputFile.json=${resultsPath(report)}`,
      '--retry=0',
      '--allowOnly=false',
    ],
    cwd: '.',
  };
}

/** `vitest list --json=<listing> --allowOnly=false`: the executable cases, without running them. */
export function vitestListing(launcher: string, report: string): Listing {
  return {
    tool: 'node',
    args: [launcher, 'list', `--json=${report}`, '--allowOnly=false'],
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function parse(bytes: Uint8Array, code: VitestRefusalCode): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new VitestReportRefusal(code);
  }
}
/** A path Vitest wrote (absolute, with `/`), relative to the root with `/`. */
const fileOf = (root: string, path: string) =>
  relative(root, path.split('/').join(sep)).split(sep).join('/');
/** A case's identity: its file and its titles as Vitest joins them (`describe > test`). */
const identity = (file: string, name: string) => JSON.stringify([file, name]);
const add = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

interface Listed {
  readonly cases: ReadonlyMap<string, number>;
  readonly files: ReadonlyMap<string, number>;
}

/** Vitest's `list --json` answer: an array of `{ name, file, projectName? }`, none empty. */
function readListing(bytes: Uint8Array, root: string): Listed {
  const document = parse(bytes, 'unreadable_listing');
  if (!Array.isArray(document)) throw new VitestReportRefusal('unreadable_listing');
  const cases = new Map<string, number>();
  const files = new Map<string, number>();
  for (const entry of document) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some((key) => key !== 'name' && key !== 'file' && key !== 'projectName') ||
      typeof entry['name'] !== 'string' ||
      typeof entry['file'] !== 'string' ||
      (entry['projectName'] !== undefined && typeof entry['projectName'] !== 'string')
    )
      throw new VitestReportRefusal('unreadable_listing');
    const file = fileOf(root, entry['file']);
    add(cases, identity(file, entry['name']));
    add(files, file);
  }
  if (cases.size === 0) throw new VitestReportRefusal('empty_listing');
  return { cases, files };
}

/** How a case ended, in the classes the JUnit report and the JSON results share. */
type Ending = 'passed' | 'failed' | 'skipped';
/** A case's identity with how it ended. */
const ended = (key: string, ending: Ending) => JSON.stringify([key, ending]);
const endings: Readonly<Record<string, Ending>> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  pending: 'skipped',
  todo: 'skipped',
  disabled: 'skipped',
};

/**
 * Vitest's JSON results, read for what the JUnit report does not show: a case that passed after a
 * failed attempt (its `failureMessages` keep the failure) refuses. Each case is read with its
 * identity (file, `ancestorTitles` and `title` joined by ` > `, as the JUnit report names it) and how
 * it ended.
 */
function readResults(bytes: Uint8Array, root: string): ReadonlyMap<string, number> {
  const document = parse(bytes, 'unreadable_results');
  if (!isRecord(document) || !Array.isArray(document['testResults']))
    throw new VitestReportRefusal('unreadable_results');
  const cases = new Map<string, number>();
  for (const result of document['testResults']) {
    if (
      !isRecord(result) ||
      typeof result['name'] !== 'string' ||
      !Array.isArray(result['assertionResults'])
    )
      throw new VitestReportRefusal('unreadable_results');
    const file = fileOf(root, result['name']);
    for (const assertion of result['assertionResults']) {
      if (
        !isRecord(assertion) ||
        typeof assertion['status'] !== 'string' ||
        !Object.hasOwn(endings, assertion['status']) ||
        typeof assertion['title'] !== 'string' ||
        !Array.isArray(assertion['ancestorTitles']) ||
        !assertion['ancestorTitles'].every((title) => typeof title === 'string') ||
        !Array.isArray(assertion['failureMessages'])
      )
        throw new VitestReportRefusal('unreadable_results');
      const ending = endings[assertion['status']]!;
      if (ending === 'passed' && assertion['failureMessages'].length > 0)
        throw new VitestReportRefusal('retried_case');
      const name = [...(assertion['ancestorTitles'] as string[]), assertion['title']].join(' > ');
      add(cases, ended(identity(file, name), ending));
    }
  }
  return cases;
}

interface FileTally {
  cases: number;
  failed: number;
  skipped: number;
}

/**
 * Vitest's JUnit report: one `<testsuite>` per file named by its path relative to the root, each
 * case's `classname` that path. Every case must come from a member; the report must agree with the
 * listing case by case (each listed case reported; each passed case listed; a case outside the
 * listing may only fail or be skipped, as a file that fails to load or a case skipped when listed);
 * the JSON results show no case passed on a retry and end every case as the report does; the exit code
 * must be 1 exactly when a case failed; a run without a case is no result.
 */
export function readVitestEvidence(input: {
  readonly report: Uint8Array;
  readonly results: Uint8Array;
  readonly listing: Uint8Array | null;
  readonly step: StepBody;
  readonly exit: number | null;
  readonly root: string;
}): RunnerEvidence {
  if (input.listing === null) throw new VitestReportRefusal('missing_listing');
  const listed = readListing(input.listing, input.root);
  const members = new Set(input.step.members);
  for (const file of listed.files.keys())
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
  let cases;
  try {
    cases = readJUnit(input.report).cases;
  } catch (error) {
    if (error instanceof JUnitRefusal) throw new VitestReportRefusal('unreadable_report');
    throw error;
  }
  const reported = new Map<string, number>();
  const passed = new Map<string, number>();
  const outcomes = new Map<string, number>();
  const tallies = new Map<string, FileTally>();
  for (const testcase of cases) {
    const file = testcase.classname;
    if (file === null || testcase.suites.length !== 1 || testcase.suites[0] !== file)
      throw new VitestReportRefusal('unreadable_report');
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
    if (testcase.outcome === 'skipped_failure') throw new VitestReportRefusal('unreadable_report');
    const key = identity(file, testcase.name);
    add(reported, key);
    const tally = tallies.get(file) ?? { cases: 0, failed: 0, skipped: 0 };
    tally.cases += 1;
    const ending: Ending =
      testcase.outcome === 'failed' || testcase.outcome === 'errored'
        ? 'failed'
        : testcase.outcome === 'skipped'
          ? 'skipped'
          : 'passed';
    if (ending === 'failed') tally.failed += 1;
    if (ending === 'skipped') tally.skipped += 1;
    if (ending === 'passed') add(passed, key);
    add(outcomes, ended(key, ending));
    tallies.set(file, tally);
  }
  for (const [key, count] of listed.cases)
    if ((reported.get(key) ?? 0) < count) throw new VitestReportRefusal('listing_mismatch');
  for (const [key, count] of passed)
    if (count > (listed.cases.get(key) ?? 0)) throw new VitestReportRefusal('listing_mismatch');
  // The JSON results must be the JUnit report case by case and ending by ending; only a failing
  // case of the report may be missing from them (Vitest writes a file that fails to load as a
  // failing case of the report and as no case of the results).
  const results = readResults(input.results, input.root);
  for (const key of new Set([...results.keys(), ...outcomes.keys()])) {
    const inResults = results.get(key) ?? 0;
    const inReport = outcomes.get(key) ?? 0;
    const failing = (JSON.parse(key) as [string, Ending])[1] === 'failed';
    if (failing ? inResults > inReport : inResults !== inReport)
      throw new VitestReportRefusal('results_mismatch');
  }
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
  if (total === 0) throw new VitestReportRefusal('empty_run');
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
  const ownStep = (step: StepDraft): boolean => {
    if (
      step.class !== 'test' ||
      step.runner !== vitestRunnerName ||
      step.testKind !== vitestTestKind ||
      step.members.length === 0 ||
      step.needs.window ||
      step.outputs.length !== 2
    )
      return false;
    const path = launcher();
    const [results, report] = step.outputs as readonly [string, string];
    return (
      path !== null &&
      results === resultsPath(report) &&
      sameCommand(step.command, vitestTestCommand(path, report))
    );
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
      // Vitest's own configuration may select files of another pattern: without a single
      // candidate there is no step whose listing could show them, so the suite is unknown.
      if (files.length === 0) return { outcome: 'unknown' };
      return { outcome: 'found', files, definite: false };
    },
    wholeSuite: true,
    reportExtension: 'xml',
    obligations: (members) => [{ name: '', members, capture: false }],
    command: (_obligation, report) => vitestTestCommand(requiredLauncher(), report),
    outputs: (report) => [resultsPath(report), report].sort(),
    reportsOnStdout: false,
    listing: (_obligation, report) => vitestListing(requiredLauncher(), report),
    inventory(report, step) {
      const listed = readListing(report, root);
      const members = new Set(step.members);
      for (const file of listed.files.keys())
        if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
      return [...listed.files]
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
      const [results] = input.outputs;
      if (results === undefined || input.outputs.length !== 1)
        throw new VitestReportRefusal('foreign_step');
      return readVitestEvidence({ ...input, results, root });
    },
    evidence(report, step, exit) {
      return runner.read({ report, outputs: [], listing: null, step, exit });
    },
  };
  return Object.freeze(runner);
}
