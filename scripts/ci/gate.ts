// `ci-gate`: decides whether a CI run met the obligations of its event. It is the one required
// check of `main`.
//
//   node scripts/ci/gate.ts
//
// Environment: CI_RESULTS, CI_RESULT_* and CI_OUT_* from needs, GITHUB_EVENT_NAME and GITHUB_SHA (set by
// GitHub Actions), GITHUB_STEP_SUMMARY (optional).
//
// Each event gives the check its meaning (obligationsOf below).
//   - pull_request: the head may enter the queue. Format, types and the tests near the change
//     passed (scripts/ci/select.ts). It says nothing about the rest of the suite.
//   - merge_group: Linux ran in full on the proposed commit, in CI or the required queue verifier.
//     Where Windows can be affected, CI ran its proof and either the full suite or the regression
//     and change-specific tests of a mapped group.
//   - schedule and workflow_dispatch: both full suites and the Windows proof passed. The nightly run
//     takes the lowest Node line, which no ordinary group runs.
//
// The gate is red when the planner did not succeed; when its contract is unreadable, names another
// event or commit, misses an obligation, names an unknown one, leaves out or adds a job against the
// rules of the event or disagrees with the job outputs the jobs were started by (the flags, the
// matrices, the type check and gitleaks steps); when a required job did not succeed
// (failed, cancelled, skipped or missing); when a job ran that the plan did not require; and when the
// gate sees a job it does not know or misses one. "Every need is success or skipped" is never
// enough: a job skipped by mistake would pass.
//
// Threat model: the external boundary is the `needs` context and the plan contract inside it; both
// are read exactly, and any deviation is red. The workflow and this script come from the commit
// under test, as every workflow of a pull request does; changes to them are reviewed.
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';

import { isSuiteFile, maxPartsFor, type Platform } from './test-parts.ts';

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
  readonly version: 6;
  readonly event: PlannedEvent;
  /** The commit of the run (`github.sha`): the merge commit of a pull request, the group head. */
  readonly sha: string;
  /** Pull requests only. */
  readonly admission: Admission | null;
  readonly jobs: Readonly<Record<Obligation, boolean>>;
  /**
   * The test files of each `test-part` part, the same on every Node line; null when it does not run.
   * A pull request names the selected files. Any other run names the whole suite, and each runner
   * proves that on its own checkout.
   */
  readonly linuxParts: readonly (readonly string[])[] | null;
  /** The package test files of each `windows-test-part` part, read the same way. */
  readonly windowsParts: readonly (readonly string[])[] | null;
  /** The change holds only the version metadata of a release. */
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

/**
 * The Node lines of the Linux tests; ci.yml maps each to its exact version. The reference line is
 * 26, which the queue verifier runs for every merge group, so the nightly run adds the lowest one.
 */
export const NODE_LINES: Readonly<Record<PlannedEvent, readonly string[]>> = {
  pull_request: ['26'],
  merge_group: ['24.12', '26'],
  schedule: ['24.12'],
  workflow_dispatch: ['24.12', '26'],
};
const TEST_FILE = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[\w.@+-]+(?:\/[\w.@+-]+)*\.test\.(?:ts|mjs)$/;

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

/** The job output `test-gitleaks`: whether `test-part` runs a test that needs gitleaks. */
export function testGitleaksOutput(contract: Contract): string {
  return String(contract.linuxParts?.flat().some(needsGitleaks) ?? false);
}

/** Each runner also proves coverage against its own checkout. */
function partsProblem(platform: Platform, parts: unknown, event: PlannedEvent): string | undefined {
  if (parts === null) return undefined;
  const name = platform === 'linux' ? 'Linux' : 'Windows';
  const problem = `the ${name} parts of the plan contract are not a partition into sorted lists`;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > maxPartsFor(platform, event))
    return problem;
  const seen = new Set<string>();
  for (const part of parts) {
    if (!Array.isArray(part) || part.length === 0) return problem;
    for (const [at, file] of part.entries()) {
      if (typeof file !== 'string' || !TEST_FILE.test(file) || !isSuiteFile(platform, file))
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

/** One job per part. A job that does not run gets part 0 of 0, which would fail if it ever did. */
function partsMatrix(parts: Contract['linuxParts']) {
  return { part: parts?.map((_, at) => at + 1) ?? [0], parts: [parts?.length ?? 0] };
}

/** The job output `windows-matrix`: the strategy matrix of `windows-test-part`. */
export function windowsMatrixOutput(contract: Contract): string {
  return JSON.stringify(partsMatrix(contract.windowsParts));
}

/** The job output `test-matrix`: the strategy matrix of `test-part`. */
export function testMatrixOutput(contract: Contract): string {
  return JSON.stringify({ line: NODE_LINES[contract.event], ...partsMatrix(contract.linuxParts) });
}

// Send each partition once. The Windows job and the gate receive the same independent
// windows-parts output. Bind its exact bytes to the planner's contract before reading it.
export function contractOutput(contract: Contract): string {
  return JSON.stringify({
    ...contract,
    windowsParts: windowsDigest(windowsPartsOutput(contract)),
  });
}

function windowsDigest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function readPlanOutput(text: string, windows: unknown): Contract | string {
  try {
    const wire: unknown = JSON.parse(text);
    if (
      !isRecord(wire) ||
      typeof windows !== 'string' ||
      wire.windowsParts !== windowsDigest(windows)
    )
      return 'the job output windows-parts disagrees with the plan contract';
    wire.windowsParts = windows === '' ? null : JSON.parse(windows);
    return readContract(JSON.stringify(wire));
  } catch {
    return 'the plan contract or its Windows parts are not JSON';
  }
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
  if (value.version !== 6) return 'the plan contract has another version';
  const { event, sha, admission, jobs, linuxParts, windowsParts, typecheck, reasons } = value;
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
  const parts =
    partsProblem('linux', linuxParts, event) ?? partsProblem('windows', windowsParts, event);
  if (parts !== undefined) return parts;
  if (typeof typecheck !== 'boolean') return 'the plan contract has no type check decision';
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === 'string'))
    return 'the reasons of the plan contract are unreadable';
  return value as unknown as Contract;
}

/** The jobs a run must have, and those the plan may add. The gate holds the plan to both. */
function obligationsOf(contract: Contract): {
  readonly required: readonly Obligation[];
  readonly optional: readonly Obligation[];
} {
  switch (contract.event) {
    case 'pull_request':
      return contract.versionOnly || !contract.admission?.admitted
        ? { required: [], optional: [] }
        : { required: ['static'], optional: ['test-part', ...WINDOWS_JOBS] };
    case 'merge_group':
      // The queue verifier checks the release tree of a version change.
      if (contract.versionOnly) return { required: ['static', 'secrets'], optional: [] };
      // Without the verifier CI owes its share too. The plan adds Windows where it can matter.
      return contract.jobs['test-part']
        ? {
            required: OBLIGATIONS.filter((name) => !WINDOWS_JOBS.includes(name)),
            optional: WINDOWS_JOBS,
          }
        : { required: ['secrets'], optional: ['static', ...WINDOWS_JOBS] };
    case 'schedule':
    case 'workflow_dispatch':
      return { required: ['test-part', ...WINDOWS_JOBS], optional: [] };
  }
}

function shapeProblem(contract: Contract): string | undefined {
  const { event, jobs, typecheck } = contract;
  if ((contract.windowsParts !== null) !== jobs['windows-test-part'])
    return 'the plan gives Windows parts exactly when it requires windows-test-part, and it does not';
  if ((contract.linuxParts !== null) !== jobs['test-part'])
    return 'the plan gives Linux parts exactly when it requires test-part, and it does not';
  if (typecheck && (!jobs.static || contract.versionOnly))
    return 'the plan asks for the type check but static does not run it';
  if (event === 'merge_group' && jobs.static && !typecheck && !contract.versionOnly)
    return 'static in a merge group leaves out the type check';
  if ((event === 'pull_request') !== (contract.admission !== null))
    return 'the plan carries an admission exactly for a pull request, and it does not';
  if (contract.versionOnly && event !== 'pull_request' && event !== 'merge_group')
    return 'a version change belongs to a pull request or its merge group';
  const { required, optional } = obligationsOf(contract);
  const missing = required.find((name) => !jobs[name]);
  if (missing !== undefined) return `the plan leaves out ${missing}, which this ${event} run owes`;
  const extra = OBLIGATIONS.find(
    (name) => jobs[name] && !required.includes(name) && !optional.includes(name),
  );
  if (extra !== undefined) return `the plan adds ${extra}, which this ${event} run does not owe`;
  if (event === 'merge_group' && jobs['windows-test-part'] !== jobs['windows-proof'])
    return 'a merge group runs both Windows jobs or neither, and the plan names one';
  return undefined;
}

const MEANING: Readonly<Record<PlannedEvent, string>> = {
  pull_request:
    'the current head may enter the queue; the merge group runs the full suite on Linux and the required Windows checks',
  merge_group: 'every check CI owes passed on the merge group head',
  schedule: 'the full suites passed, Linux on the lowest Node line, and the Windows proof',
  workflow_dispatch: 'the full Linux and Windows suites and the Windows proof passed',
};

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
  const contract = readPlanOutput(outputs.contract, outputs['windows-parts'] ?? '');
  if (typeof contract === 'string') return red([contract]);
  if (contract.event !== eventName)
    return red([`the plan is for the event ${contract.event}, the run is ${eventName}`]);
  if (contract.sha !== sha) return red(['the plan is for another commit than the run']);
  const shape = shapeProblem(contract);
  if (shape !== undefined) return red([shape]);
  const meaning = MEANING[contract.event];

  if (contract.admission !== null && !contract.admission.admitted)
    problems.push(`admission refused: ${contract.admission.reason}`);
  if ((outputs['version-only'] ?? '') !== (contract.versionOnly ? 'true' : ''))
    problems.push('the version selection disagrees with the plan contract');
  if (outputs.typecheck !== String(contract.typecheck))
    problems.push('the job output typecheck disagrees with the plan contract');
  if (outputs['test-gitleaks'] !== testGitleaksOutput(contract))
    problems.push('the job output test-gitleaks disagrees with the plan contract');
  // GitHub leaves an empty output out of the needs context: a missing output reads as empty.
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
    const needs = JSON.parse(needsText) as Record<string, { outputs?: Record<string, string> }>;
    const outputs = needs.plan?.outputs;
    const contract = readPlanOutput(outputs?.contract ?? '', outputs?.['windows-parts'] ?? '');
    if (typeof contract !== 'string')
      for (const reason of contract.reasons) lines.push(`  plan: ${reason}`);
  } catch {
    // The verdict already names an unreadable context.
  }
  return lines;
}

// Keep the full list of results as well as named results. Selecting only known jobs would
// hide an extra dependency. GitHub's object filter has no defined order.
export function needsFromEnvironment(env: NodeJS.ProcessEnv): string {
  const jobs = ['plan', ...OBLIGATIONS];
  const outputs = [
    'contract',
    ...OBLIGATIONS,
    'test-matrix',
    'test-gitleaks',
    'windows-parts',
    'windows-matrix',
    'typecheck',
    'version-only',
  ];
  const get = (prefix: string, key: string) => env[prefix + key.toUpperCase().replaceAll('-', '_')];
  const results = jobs.map((name) => get('CI_RESULT_', name));
  const values = outputs.map((name) => get('CI_OUT_', name));
  if (results.includes(undefined) || values.includes(undefined)) return '';
  try {
    const all: unknown = JSON.parse(env.CI_RESULTS ?? '');
    if (
      !Array.isArray(all) ||
      !all.every((result) => typeof result === 'string') ||
      JSON.stringify(all.sort()) !== JSON.stringify([...results].sort())
    )
      return '';
  } catch {
    return '';
  }
  const plan = Object.fromEntries(outputs.map((key, i) => [key, values[i]]));
  return JSON.stringify(
    Object.fromEntries(
      jobs.map((job, i) => [
        job,
        { result: results[i], ...(job === 'plan' ? { outputs: plan } : {}) },
      ]),
    ),
  );
}

function main(): void {
  const needsText = needsFromEnvironment(process.env);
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
