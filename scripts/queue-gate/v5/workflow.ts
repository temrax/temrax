// The required workflow has one accepted form. The line
// `# prettier-ignore`, then the whole workflow as exact JSON. JSON is YAML, so GitHub reads the file
// as a workflow, and the wrapper reads it with JSON alone: anything else is unreadable. The comment
// keeps the formatter from rewriting the JSON into YAML.

import { isRecord, parseExactJson, utf8 } from './json.ts';

export const REQUIRED_PATH = '.github/workflows/queue-gate.yml';
export const FORM_LINE = '# prettier-ignore\n';
/** The one step that starts a wrapper's launcher; the version names its folder. */
export const LAUNCHER_STEP = /^node (scripts\/queue-gate\/v[1-9][0-9]{0,3}\/main\.ts)$/u;

const PINNED_ACTION = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/u;

export type WorkflowReason =
  | 'workflow_unreadable'
  | 'workflow_triggers'
  | 'workflow_jobs'
  | 'workflow_needs'
  | 'workflow_action_unpinned'
  | 'workflow_launcher';

/** The workflow document of a file in the accepted form, or undefined. */
export function readWorkflow(bytes: Uint8Array): Record<string, unknown> | undefined {
  const text = utf8(bytes);
  if (text === undefined || !text.startsWith(FORM_LINE)) return undefined;
  try {
    const document = parseExactJson(text.slice(FORM_LINE.length));
    return isRecord(document) ? document : undefined;
  } catch {
    return undefined;
  }
}

export interface WorkflowCheck {
  readonly reasons: readonly WorkflowReason[];
  /** The launcher the one launcher step starts, when there is exactly one. */
  readonly launcher: string | undefined;
}

function nonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

function needsOf(job: Record<string, unknown>): string[] | undefined {
  const needs = job.needs;
  if (needs === undefined) return [];
  if (typeof needs === 'string') return [needs];
  if (Array.isArray(needs) && needs.every((need) => typeof need === 'string'))
    return needs as string[];
  return undefined;
}

function hasCycle(graph: ReadonlyMap<string, readonly string[]>): boolean {
  const state = new Map<string, 'open' | 'done'>();
  const visit = (node: string): boolean => {
    const seen = state.get(node);
    if (seen === 'done') return false;
    if (seen === 'open') return true;
    state.set(node, 'open');
    for (const next of graph.get(node) ?? []) if (visit(next)) return true;
    state.set(node, 'done');
    return false;
  };
  return [...graph.keys()].some((node) => visit(node));
}

/**
 * The static checks of one workflow file: both triggers, every job with a runner and steps, every
 * `needs` present and the job graph without a cycle, every action pinned by a full commit, and
 * exactly one step that starts a launcher. Every check runs; the reasons are their union.
 */
export function checkWorkflow(bytes: Uint8Array): WorkflowCheck {
  const document = readWorkflow(bytes);
  if (document === undefined) return { reasons: ['workflow_unreadable'], launcher: undefined };
  const reasons = new Set<WorkflowReason>();
  const on = document.on;
  if (!isRecord(on) || !Object.hasOwn(on, 'pull_request') || !Object.hasOwn(on, 'merge_group'))
    reasons.add('workflow_triggers');
  const jobs = document.jobs;
  const graph = new Map<string, readonly string[]>();
  const launchers: string[] = [];
  if (!isRecord(jobs) || Object.keys(jobs).length === 0) reasons.add('workflow_jobs');
  else {
    for (const [name, job] of Object.entries(jobs)) {
      if (!isRecord(job)) {
        reasons.add('workflow_jobs');
        continue;
      }
      const runsOn = job['runs-on'];
      const runner =
        nonEmptyText(runsOn) ||
        (Array.isArray(runsOn) && runsOn.length > 0 && runsOn.every(nonEmptyText));
      const steps = job.steps;
      if (
        Object.hasOwn(job, 'continue-on-error') ||
        !runner ||
        job.uses !== undefined ||
        !Array.isArray(steps) ||
        steps.length === 0 ||
        !steps.every(isRecord)
      )
        reasons.add('workflow_jobs');
      const needs = needsOf(job);
      if (needs === undefined || needs.some((need) => !Object.hasOwn(jobs, need)))
        reasons.add('workflow_needs');
      graph.set(name, needs ?? []);
      if (!Array.isArray(steps)) continue;
      for (const step of steps) {
        if (!isRecord(step)) continue;
        if (
          step.uses !== undefined &&
          !(typeof step.uses === 'string' && PINNED_ACTION.test(step.uses))
        )
          reasons.add('workflow_action_unpinned');
        const run = typeof step.run === 'string' ? LAUNCHER_STEP.exec(step.run) : null;
        if (run !== null) {
          if (Object.hasOwn(step, 'if') || Object.hasOwn(step, 'continue-on-error'))
            reasons.add('workflow_launcher');
          launchers.push(run[1]!);
        }
      }
    }
    if (hasCycle(graph)) reasons.add('workflow_needs');
  }
  if (launchers.length !== 1) reasons.add('workflow_launcher');
  return { reasons: [...reasons], launcher: launchers.length === 1 ? launchers[0] : undefined };
}
