// `ci-gate`: decides whether a CI run met the obligations of its event. It is meant to become the
// one required check of `main` once the merge queue is on.
//
//   node scripts/ci/gate.ts
//
// Environment: NEEDS (the job's `needs` context as JSON), GITHUB_EVENT_NAME and GITHUB_SHA (set by
// GitHub Actions), GITHUB_STEP_SUMMARY (optional).
//
// One check, two meanings, by event:
//   - pull_request in queue mode: admission to the merge queue only. The plan confirmed an open,
//     non-draft pull request into `main` at its current head. No suite ran and the gate claims none.
//   - pull_request in legacy mode, and merge_group: every obligation the plan named for this commit
//     ran and succeeded.
//
// The gate is red when the planner did not succeed; when its contract is unreadable, names another
// event or commit, misses an obligation, names an unknown one, falls short of the event's minimum or
// disagrees with the job outputs the jobs were started by; when a required job did not succeed
// (failed, cancelled, skipped or missing); when a job ran that the plan did not require; and when the
// gate sees a job it does not know or misses one. "Every need is success or skipped" is never
// enough: a job skipped by mistake would pass.
//
// Threat model: the external boundary is the `needs` context and the plan contract inside it; both
// are read exactly, and any deviation is red. The workflow and this script come from the commit
// under test, as every workflow of a pull request does; changes to them are reviewed.
import { appendFileSync } from 'node:fs';

/** The jobs of `ci.yml` the plan decides and the gate checks, by job id. */
export const OBLIGATIONS = [
  'static',
  'secrets',
  'test-part',
  'release-dry-run',
  'resources-docker',
  'synthetic-suite',
  'windows-test-part',
  'windows-proof',
] as const;

export type Obligation = (typeof OBLIGATIONS)[number];
export type Mode = 'legacy' | 'queue';
export type PlannedEvent = 'pull_request' | 'merge_group' | 'push';

export interface Admission {
  readonly admitted: boolean;
  readonly reason: string;
}

/** What the plan job promises for one run; written by scripts/ci/plan.ts. */
export interface Contract {
  readonly version: 1;
  readonly event: PlannedEvent;
  /** The commit of the run (`github.sha`): the merge commit of a pull request, the group head. */
  readonly sha: string;
  /** Pull requests and pushes only; a merge group is checked the same in both modes. */
  readonly mode: Mode | null;
  /** Pull requests in queue mode only. */
  readonly admission: Admission | null;
  readonly jobs: Readonly<Record<Obligation, boolean>>;
  readonly treeCheck: boolean;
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
  'mode',
  'admission',
  'jobs',
  'treeCheck',
  'reasons',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/** Reads a contract exactly; returns the reason when it is not one. */
export function readContract(text: string): Contract | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'the plan contract is not JSON';
  }
  if (!isRecord(value) || !hasExactKeys(value, CONTRACT_KEYS))
    return 'the plan contract does not have exactly the contract fields';
  if (value.version !== 1) return 'the plan contract has another version';
  const { event, sha, mode, admission, jobs, treeCheck, reasons } = value;
  if (event !== 'pull_request' && event !== 'merge_group' && event !== 'push')
    return 'the plan contract names an unknown event';
  if (typeof sha !== 'string' || !FULL_SHA.test(sha))
    return 'the plan contract names no full commit';
  if (mode !== null && mode !== 'legacy' && mode !== 'queue')
    return 'the plan contract names an unknown mode';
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
  if (typeof treeCheck !== 'boolean') return 'the plan contract has no tree-check decision';
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === 'string'))
    return 'the reasons of the plan contract are unreadable';
  return value as unknown as Contract;
}

/** The obligations an event requires whatever the planner selects; the gate holds the plan to it. */
export function minimumOf(event: PlannedEvent, mode: Mode | null): readonly Obligation[] {
  if (event === 'merge_group' || (event === 'pull_request' && mode === 'legacy'))
    return OBLIGATIONS.filter((name) => name !== 'release-dry-run');
  return [];
}

/** The shape of the contract for its event: mode and admission belong to certain events only. */
function shapeProblem(contract: Contract): string | undefined {
  switch (contract.event) {
    case 'merge_group':
      if (contract.mode !== null) return 'a merge group plan names a mode';
      if (contract.admission !== null) return 'a merge group plan carries an admission';
      return undefined;
    case 'pull_request':
      if (contract.mode === null) return 'a pull request plan names no mode';
      if (contract.mode === 'queue' && contract.admission === null)
        return 'a pull request plan in queue mode carries no admission';
      if (contract.mode === 'legacy' && contract.admission !== null)
        return 'a pull request plan in legacy mode carries an admission';
      return undefined;
    case 'push':
      return 'the gate decides pull requests and merge groups, not pushes';
  }
}

function meaningOf(contract: Contract): string {
  if (contract.event === 'pull_request' && contract.mode === 'queue')
    return 'admission to the merge queue: an open, non-draft pull request into main at its current head; no suite ran on the pull request';
  if (contract.event === 'merge_group')
    return 'the planned obligations passed on the merge group head';
  return 'the planned obligations passed on the pull request (legacy mode)';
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
  for (const name of minimumOf(contract.event, contract.mode))
    if (!contract.jobs[name])
      problems.push(`the plan leaves out ${name}, which every ${contract.event} run requires`);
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
