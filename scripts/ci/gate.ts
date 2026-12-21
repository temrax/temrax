// `ci-gate`: decides whether a CI run met the obligations of its event. It is the one required
// check of `main`.
//
//   node scripts/ci/gate.ts
//
// Environment: NEEDS (the job's `needs` context as JSON), GITHUB_EVENT_NAME and GITHUB_SHA (set by
// GitHub Actions), GITHUB_STEP_SUMMARY (optional).
//
// Each event gives the check its meaning.
//   - pull_request: check admission at the live head and run the selected Windows jobs.
//   - schedule and workflow_dispatch: run both full suites and the Windows proof.
//   - merge_group: every obligation the plan named for this commit ran and succeeded. The plan
//     names them from the change set (scripts/ci/select.ts); `static` and `secrets` are the minimum.
//
// The gate is red when the planner did not succeed; when its contract is unreadable, names another
// event or commit, misses an obligation, names an unknown one, falls short of the event's minimum or
// disagrees with the job outputs the jobs were started by (the flags, the Linux test files and their
// matrix, the type check and gitleaks steps); when a required job did not succeed
// (failed, cancelled, skipped or missing); when a job ran that the plan did not require; and when the
// gate sees a job it does not know or misses one. "Every need is success or skipped" is never
// enough: a job skipped by mistake would pass.
//
// Threat model: the external boundary is the `needs` context and the plan contract inside it; both
// are read exactly, and any deviation is red. The workflow and this script come from the commit
// under test, as every workflow of a pull request does; changes to them are reviewed.
import { appendFileSync } from 'node:fs';

import { MAX_PARTS, isSuiteFile, type Platform } from './test-parts.ts';

/** The jobs of `ci.yml` the plan decides and the gate checks, by job id. */
export const OBLIGATIONS = [
  'static',
  'secrets',
  'test-part',
  'resources-docker',
  'synthetic-suite',
  'windows-test-part',
  'windows-proof',
] as const;

export type Obligation = (typeof OBLIGATIONS)[number];
export const WINDOWS_JOBS: readonly Obligation[] = ['windows-test-part', 'windows-proof'];
export type PlannedEvent = 'pull_request' | 'merge_group' | 'schedule' | 'workflow_dispatch';

export interface Admission {
  readonly admitted: boolean;
  readonly reason: string;
}

/** What the plan job promises for one run; written by scripts/ci/plan.ts. */
export interface Contract {
  readonly version: 5;
  readonly event: PlannedEvent;
  /** The commit of the run (`github.sha`): the merge commit of a pull request, the group head. */
  readonly sha: string;
  /** Pull requests only. */
  readonly admission: Admission | null;
  readonly jobs: Readonly<Record<Obligation, boolean>>;
  /** The Linux test files `test-part` runs; null for the whole suite or when it does not run. */
  readonly linuxTests: readonly string[] | null;
  /** Shared by both Node lines. Null requests Node sharding when Linux runs. */
  readonly linuxParts: readonly (readonly string[])[] | null;
  /** The package test files of each `windows-test-part` part; null when it does not run. */
  readonly windowsParts: readonly (readonly string[])[] | null;
  readonly versionOnly?: true;
  /** Whether static runs the full type check. */
  readonly typecheck: boolean;
  /** Why each job is or is not required, for the run summary. */
  readonly reasons: readonly string[];
}

export interface GateVerdict {
  readonly passed: boolean;
  readonly problems: readonly string[];
  /** What a green gate means for this run. */
  readonly meaning: string;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const CONTRACT_KEYS = [
  'version',
  'event',
  'sha',
  'admission',
  'jobs',
  'linuxTests',
  'linuxParts',
  'windowsParts',
  'typecheck',
  'reasons',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/** The Node lines of the Linux tests; ci.yml maps each to its exact version. */
export const NODE_LINES = ['24.12', '26'] as const;
/** Preserve the full five-shard run if the Linux measurements cannot be read. */
export const FALLBACK_SHARDS = 5;
const TEST_FILE = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[\w.@+-]+(?:\/[\w.@+-]+)*\.test\.(?:ts|mjs)$/;

/** Whether a path may stand in the Linux tests of a contract: a test file of plain words. */
export function isContractTestPath(path: string): boolean {
  return TEST_FILE.test(path);
}

function linuxTestsProblem(linuxTests: unknown): string | undefined {
  if (linuxTests === null) return undefined;
  if (
    !Array.isArray(linuxTests) ||
    linuxTests.length === 0 ||
    !linuxTests.every((test, at) => {
      const before: unknown = linuxTests[at - 1];
      return (
        typeof test === 'string' &&
        isContractTestPath(test) &&
        (at === 0 || (typeof before === 'string' && before < test))
      );
    })
  )
    return 'the Linux tests of the plan contract are not a sorted list of test files';
  return undefined;
}

/** The same part count drives the matrix and the runner's check. */
export function linuxPartCount(contract: Contract): number {
  return contract.linuxParts?.length ?? FALLBACK_SHARDS;
}

/** The job output `test-files`: the selected files as JSON, empty for the whole suite. */
export function testFilesOutput(contract: Contract): string {
  return contract.linuxTests === null ? '' : JSON.stringify(contract.linuxTests);
}

/**
 * The Linux tests that need gitleaks on PATH: the hook tests, the hook bootstrap test, which
 * commits through the real hooks, and the checked `gh` command, which checks every text with the
 * hooks' gitleaks. A folder ends in `/`. Such a test fails without gitleaks; it never skips. The
 * gate test holds the list to every test of the tree that runs the hooks or gitleaks.
 */
export const GITLEAKS_TESTS: readonly string[] = [
  '.githooks/test/',
  'scripts/test/bootstrap-hooks.test.ts',
  'scripts/test/checked-gh.test.ts',
];

/** Whether a Linux test file needs gitleaks on PATH. */
export function needsGitleaks(test: string): boolean {
  return GITLEAKS_TESTS.some((paths) =>
    paths.endsWith('/') ? test.startsWith(paths) : test === paths,
  );
}

/**
 * The job output `test-gitleaks`: whether `test-part` installs gitleaks, that is whether it runs
 * the whole suite or a selected test that needs it.
 */
export function testGitleaksOutput(contract: Contract): string {
  return String(
    contract.jobs['test-part'] &&
      (contract.linuxTests === null || contract.linuxTests.some(needsGitleaks)),
  );
}

/** Each runner also proves coverage against its own checkout. */
function partsProblem(platform: Platform, parts: unknown): string | undefined {
  if (parts === null) return undefined;
  const name = platform === 'linux' ? 'Linux' : 'Windows';
  const problem = `the ${name} parts of the plan contract are not a partition into sorted lists`;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PARTS[platform])
    return problem;
  const seen = new Set<string>();
  for (const part of parts) {
    if (!Array.isArray(part) || part.length === 0) return problem;
    for (const [at, file] of part.entries()) {
      if (typeof file !== 'string' || !isContractTestPath(file) || !isSuiteFile(platform, file))
        return problem;
      const before: unknown = part[at - 1];
      if (seen.has(file) || (at > 0 && !(typeof before === 'string' && before < file)))
        return problem;
      seen.add(file);
    }
  }
  return undefined;
}

/** The job output `windows-parts`: the parts as JSON, empty when Windows does not run. */
export function windowsPartsOutput(contract: Contract): string {
  return contract.windowsParts === null ? '' : JSON.stringify(contract.windowsParts);
}

/** The job output `windows-matrix`: the strategy matrix of `windows-test-part`. */
export function windowsMatrixOutput(contract: Contract): string {
  const parts = contract.windowsParts?.length ?? MAX_PARTS.windows;
  return JSON.stringify({
    part: Array.from({ length: parts }, (_, at) => at + 1),
    parts: [parts],
  });
}

/** The job output `test-matrix`: the strategy matrix of `test-part`. */
export function testMatrixOutput(contract: Contract): string {
  const parts = linuxPartCount(contract);
  return JSON.stringify({
    line: NODE_LINES,
    part: Array.from({ length: parts }, (_, at) => at + 1),
    parts: [parts],
  });
}

/** Reads a contract exactly; returns the reason when it is not one. */
export function readContract(text: string): Contract | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'the plan contract is not JSON';
  }
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      value.versionOnly === true ? [...CONTRACT_KEYS, 'versionOnly'] : CONTRACT_KEYS,
    )
  )
    return 'the plan contract does not have exactly the contract fields';
  if (value.version !== 5) return 'the plan contract has another version';
  const { event, sha, admission, jobs, linuxTests, linuxParts, windowsParts, typecheck, reasons } =
    value;
  if (
    event !== 'pull_request' &&
    event !== 'merge_group' &&
    event !== 'schedule' &&
    event !== 'workflow_dispatch'
  )
    return 'the plan contract names an unknown event';
  if (typeof sha !== 'string' || !FULL_SHA.test(sha))
    return 'the plan contract names no full commit';
  if (
    admission !== null &&
    !(
      isRecord(admission) &&
      hasExactKeys(admission, ['admitted', 'reason']) &&
      typeof admission.admitted === 'boolean' &&
      typeof admission.reason === 'string'
    )
  )
    return 'the admission of the plan contract is unreadable';
  if (!isRecord(jobs)) return 'the plan contract has no job list';
  const unknown = Object.keys(jobs).find(
    (name) => !(OBLIGATIONS as readonly string[]).includes(name),
  );
  if (unknown !== undefined) return `the plan contract names an unknown obligation: ${unknown}`;
  const missing = OBLIGATIONS.find((name) => typeof jobs[name] !== 'boolean');
  if (missing !== undefined) return `the plan contract misses the obligation ${missing}`;
  const tests = linuxTestsProblem(linuxTests);
  if (tests !== undefined) return tests;
  const parts = partsProblem('linux', linuxParts) ?? partsProblem('windows', windowsParts);
  if (parts !== undefined) return parts;
  if (
    value.versionOnly &&
    (event !== 'merge_group' ||
      typecheck ||
      OBLIGATIONS.some((name) => jobs[name] !== minimumOf('merge_group').includes(name)))
  )
    return 'a version change needs the queue and only its release preflight';
  if (typeof typecheck !== 'boolean') return 'the plan contract has no type check decision';
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === 'string'))
    return 'the reasons of the plan contract are unreadable';
  return value as unknown as Contract;
}

/**
 * The obligations an event requires whatever the planner selects; the gate holds the plan to it.
 * The preflight checks every change; the rest follows the change set (scripts/ci/select.ts).
 */
export function minimumOf(event: PlannedEvent): readonly Obligation[] {
  if (event === 'schedule' || event === 'workflow_dispatch') return ['test-part', ...WINDOWS_JOBS];
  return event === 'merge_group' ? ['static', 'secrets'] : [];
}

/** A Windows job belongs to PR admission or a full run. */
function shapeProblem(contract: Contract): string | undefined {
  if ((contract.windowsParts !== null) !== contract.jobs['windows-test-part'])
    return 'the plan gives Windows parts exactly when it requires windows-test-part, and it does not';
  if ((contract.linuxTests !== null || contract.linuxParts !== null) && !contract.jobs['test-part'])
    return 'the plan names Linux tests but does not require test-part';
  if (contract.typecheck && !contract.jobs.static)
    return 'the plan asks for the type check but does not require static';
  switch (contract.event) {
    case 'schedule':
    case 'workflow_dispatch':
      if (
        contract.admission !== null ||
        contract.linuxTests !== null ||
        OBLIGATIONS.some((name) => !minimumOf(contract.event).includes(name) && contract.jobs[name])
      )
        return 'the run must cover the full Linux and Windows suites';
      return undefined;
    case 'merge_group':
      if (contract.admission !== null) return 'a merge group plan carries an admission';
      if (WINDOWS_JOBS.some((name) => contract.jobs[name]))
        return 'a merge group cannot run Windows jobs';
      return undefined;
    case 'pull_request':
      if (contract.admission === null) return 'a pull request plan carries no admission';
      if (OBLIGATIONS.some((name) => contract.jobs[name] && !WINDOWS_JOBS.includes(name)))
        return 'a pull request may run only selected Windows jobs';
      return undefined;
  }
}

function meaningOf(contract: Contract): string {
  if (contract.event === 'pull_request')
    return 'admission passed at the current pull request head with all selected Windows checks';
  if (contract.event === 'schedule' || contract.event === 'workflow_dispatch')
    return 'the full Linux and Windows suites and Windows proof passed';
  return 'the planned obligations passed on the merge group head';
}

/**
 * Judges the `needs` context of the gate job (JSON) for the event and commit of the run. Never
 * throws: every doubt is a problem, and any problem is red.
 */
export function judge(needsText: string, eventName: string, sha: string): GateVerdict {
  const red = (problems: string[], meaning = 'nothing'): GateVerdict => ({
    passed: false,
    problems,
    meaning,
  });
  let needs: unknown;
  try {
    needs = JSON.parse(needsText);
  } catch {
    return red(['the needs context is not JSON']);
  }
  if (!isRecord(needs)) return red(['the needs context is not an object']);
  const expected = ['plan', ...OBLIGATIONS];
  const problems: string[] = [];
  for (const name of Object.keys(needs))
    if (!expected.includes(name)) problems.push(`the gate sees a job it does not know: ${name}`);
  for (const name of expected)
    if (!isRecord(needs[name]) || typeof needs[name].result !== 'string')
      problems.push(`the gate does not see the job ${name}`);
  if (problems.length > 0) return red(problems);

  const plan = needs.plan as Record<string, unknown>;
  if (plan.result !== 'success')
    return red([`the planner did not succeed (${String(plan.result)})`]);
  const outputs = plan.outputs;
  if (!isRecord(outputs) || typeof outputs.contract !== 'string')
    return red(['the planner left no contract']);
  const contract = readContract(outputs.contract);
  if (typeof contract === 'string') return red([contract]);
  if (contract.event !== eventName)
    return red([`the plan is for the event ${contract.event}, the run is ${eventName}`]);
  if (contract.sha !== sha) return red(['the plan is for another commit than the run']);
  const shape = shapeProblem(contract);
  if (shape !== undefined) return red([shape]);
  const meaning = meaningOf(contract);

  if (contract.admission !== null && !contract.admission.admitted)
    problems.push(`admission refused: ${contract.admission.reason}`);
  for (const name of minimumOf(contract.event))
    if (!contract.jobs[name])
      problems.push(`the plan leaves out ${name}, which every ${contract.event} run requires`);
  if ((outputs['version-only'] ?? '') !== (contract.versionOnly ? 'true' : ''))
    problems.push('the version selection disagrees with the plan contract');
  if (outputs.typecheck !== String(contract.typecheck))
    problems.push('the job output typecheck disagrees with the plan contract');
  if (outputs['test-gitleaks'] !== testGitleaksOutput(contract))
    problems.push('the job output test-gitleaks disagrees with the plan contract');
  // GitHub leaves an empty output out of the needs context: a missing output reads as empty.
  if ((outputs['test-files'] ?? '') !== testFilesOutput(contract))
    problems.push('the job output test-files disagrees with the plan contract');
  if (outputs['test-matrix'] !== testMatrixOutput(contract))
    problems.push('the job output test-matrix disagrees with the plan contract');
  if ((outputs['windows-parts'] ?? '') !== windowsPartsOutput(contract))
    problems.push('the job output windows-parts disagrees with the plan contract');
  if (outputs['windows-matrix'] !== windowsMatrixOutput(contract))
    problems.push('the job output windows-matrix disagrees with the plan contract');
  for (const name of OBLIGATIONS) {
    const required = contract.jobs[name];
    if (outputs[name] !== String(required))
      problems.push(`the job output for ${name} disagrees with the plan contract`);
    const result = (needs[name] as Record<string, unknown>).result;
    if (required && result !== 'success')
      problems.push(`required job ${name} is ${String(result)}`);
    if (!required && result !== 'skipped')
      problems.push(`job ${name} is ${String(result)}, but the plan did not require it`);
  }
  return { passed: problems.length === 0, problems, meaning };
}

function summaryLines(verdict: GateVerdict, needsText: string): string[] {
  const lines = [
    `ci-gate: ${verdict.passed ? 'green' : 'red'}`,
    `meaning of green: ${verdict.meaning}`,
  ];
  for (const problem of verdict.problems) lines.push(`- ${problem}`);
  try {
    const needs = JSON.parse(needsText) as Record<string, { outputs?: { contract?: string } }>;
    const contract = readContract(needs.plan?.outputs?.contract ?? '');
    if (typeof contract !== 'string')
      for (const reason of contract.reasons) lines.push(`  plan: ${reason}`);
  } catch {
    // The verdict already names an unreadable context.
  }
  return lines;
}

function main(): void {
  const needsText = process.env.NEEDS ?? '';
  const verdict = judge(
    needsText,
    process.env.GITHUB_EVENT_NAME ?? '',
    process.env.GITHUB_SHA ?? '',
  );
  const lines = summaryLines(verdict, needsText);
  process.stdout.write(`${lines.join('\n')}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary !== '')
    appendFileSync(summary, `${lines.map((line) => `    ${line}`).join('\n')}\n`);
  if (!verdict.passed) process.exitCode = 1;
}

if (import.meta.main) main();
