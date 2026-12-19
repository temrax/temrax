// `stack-python`: the stack adapter for Python projects (REQ-STACK-001, REQ-STACK-008, record 0004).
// It answers one stack-protocol request about the checkout it runs in, with the runner plugins the
// entry layer composed into it. It starts no process and never runs Python: every command it
// proposes is data the core runs through the supervisor with the project's own Python.
//
// Tier 1 (generic execution, REQ-STACK-003): every change affects the whole suite of every runner,
// so the plan is the whole suite; each runner runs its suite as the project's configuration selects
// it, and its listing decides which files run. The adapter offers no reuse. Unmapped changed paths
// are named.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { InventoryFile, StepDraft } from '@temrax/core/evidence';
import {
  parseStackRequest,
  stackRequestDigest,
  StackProtocolRefusal,
  type StackOperation,
  type StackOutputs,
  type StackRefusalReason,
  type StackRequest,
  type StepInventory,
} from '@temrax/schema/stack-protocol';
import type { StepBody } from '@temrax/schema/verify';
import { classifyPath, pathClasses } from './layout.ts';
import type { PythonRunner } from './runners.ts';
import { reportPath, testStep } from './steps.ts';

export { classifyPath, pathClasses } from './layout.ts';
export type { PathClass } from './layout.ts';
export { reportPath, testStep } from './steps.ts';
export type { PythonRunner, RunnerReport, RunnerTests } from './runners.ts';

export const pythonStackName = 'python';
export const pythonStackVersion = 1;

export type PythonStackAnswer<K extends StackOperation> =
  | { readonly outcome: 'answered'; readonly output: StackOutputs[K] }
  | { readonly outcome: 'refused'; readonly reason: StackRefusalReason };

export interface PythonStackOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
  /** The verifier owns this directory. The protocol only carries logical paths. */
  readonly reportRoot?: string;
  readonly runners: readonly PythonRunner[];
}

export interface PythonStack {
  answer<K extends StackOperation>(
    request: Extract<StackRequest, { operation: K }>,
  ): PythonStackAnswer<K>;
}

const refused = (reason: StackRefusalReason) => ({ outcome: 'refused', reason }) as const;
const answered = <K extends StackOperation>(output: StackOutputs[K]) =>
  ({ outcome: 'answered', output }) as const;
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const sameList = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

/** The candidate test files of every runner, or `null` when a runner cannot read the project. */
function runnerTests(
  runners: readonly PythonRunner[],
): ReadonlyMap<string, readonly string[]> | null {
  const tests = new Map<string, readonly string[]>();
  for (const runner of runners) {
    const found = runner.tests();
    if (found.outcome !== 'found') return null;
    tests.set(runner.runner, found.files);
  }
  return tests;
}

export function pythonStack(options: PythonStackOptions): PythonStack {
  const { root } = options;
  const runners = new Map(options.runners.map((runner) => [runner.runner, runner]));
  const ordered = [...runners.values()].sort((a, b) => (a.runner < b.runner ? -1 : 1));

  function describe(): PythonStackAnswer<'describe'> {
    return answered<'describe'>({
      adapter: pythonStackName,
      adapterVersion: pythonStackVersion,
      pathClasses: [...pathClasses],
      testKinds: sorted(ordered.map((runner) => runner.testKind)),
      runners: ordered.map(({ runner, runnerVersion }) => ({ runner, runnerVersion })),
      riskClasses: [],
      fixed: [],
    });
  }

  function layout(paths: readonly string[]): PythonStackAnswer<'layout'> {
    const tests = runnerTests(ordered);
    if (tests === null) return refused('unavailable');
    const all = new Set([...tests.values()].flat());
    return answered<'layout'>({
      classes: paths.map((path) => ({ path, class: classifyPath(path, all) })),
    });
  }

  function affected(changed: readonly string[]): PythonStackAnswer<'affected'> {
    const tests = runnerTests(ordered);
    if (tests === null) return refused('unavailable');
    const owner = new Map<string, PythonRunner>();
    for (const runner of ordered)
      for (const file of tests.get(runner.runner)!) {
        // A file two runners claim has no single command: the selection cannot be made.
        if (owner.has(file)) return refused('unavailable');
        owner.set(file, runner);
      }
    // An empty suite is no selection, never a passing one.
    if (owner.size === 0) return refused('unavailable');
    const all = new Set(owner.keys());
    return answered<'affected'>({
      tests: sorted(all).map((path) => ({ path, testKind: owner.get(path)!.testKind })),
      groups: ordered
        .filter((runner) => tests.get(runner.runner)!.length > 0)
        .map((runner) => ({ group: runner.runner, members: sorted(tests.get(runner.runner)!) })),
      unknown: sorted(changed.filter((path) => classifyPath(path, all) === null)),
    });
  }

  function steps(
    groups: readonly { readonly group: string; readonly members: readonly string[] }[],
  ): PythonStackAnswer<'steps'> {
    const tests = runnerTests(ordered);
    if (tests === null) return refused('unavailable');
    const answers: StackOutputs['steps']['steps'][number][] = [];
    for (const { group, members } of groups) {
      // A group is the whole suite of one runner: its command names no member, so a part of the
      // suite cannot be run on its own.
      const runner = runners.get(group);
      if (runner === undefined || !sameList(members, sorted(tests.get(group)!)))
        return refused('invalid_request');
      const step: StepDraft = testStep(runner, group, members);
      answers.push({
        group,
        step,
        qualification: runner.qualify(step),
        listing: runner.listing(step.outputs[0]!),
        report: { path: step.outputs[0]!, stdout: false },
      });
    }
    return answered<'steps'>({ steps: answers });
  }

  /**
   * The bytes of a report in the bound report directory: a regular file reached without a link
   * at any step from the root, else none (a link could show another file as the report).
   */
  function readReport(path: string): Uint8Array | null {
    try {
      const root = options.reportRoot ?? options.root;
      if (options.reportRoot && realpathSync.native(root) !== root) return null;
      const segments = path.split('/');
      for (let end = 1; end <= segments.length; end += 1) {
        const entry = lstatSync(join(root, ...segments.slice(0, end)));
        if (entry.isSymbolicLink()) return null;
        if (end === segments.length && !entry.isFile()) return null;
      }
      return readFileSync(join(root, path));
    } catch {
      return null;
    }
  }

  /** The runner of a test step and the path of its listing report, or `null`. */
  function listingOf(step: StepBody): { runner: PythonRunner; path: string } | null {
    const runner = step.runner === null ? undefined : runners.get(step.runner);
    const listing = runner?.listing(step.outputs[0] ?? '') ?? null;
    return runner === undefined || listing === null ? null : { runner, path: listing.report };
  }

  function inventory(
    exact: boolean,
    requested: readonly StepBody[],
    reports: readonly { readonly step: string; readonly report: string }[],
  ): PythonStackAnswer<'inventory'> {
    const listed = new Map(reports.map((entry) => [entry.step, entry.report]));
    const answers: StepInventory[] = [];
    for (const step of requested) {
      // Only a test step has cases to list.
      if (step.class !== 'test') {
        answers.push({ step: step.id, outcome: 'not_listable', files: null });
        continue;
      }
      const own = listingOf(step);
      if (own === null) return refused('invalid_request');
      const path = listed.get(step.id);
      // The listing's report is where the step's listing said; without it nothing is listed.
      if (path !== undefined && path !== own.path) return refused('invalid_request');
      const bytes = path === undefined ? null : readReport(path);
      let files: readonly InventoryFile[] | null = null;
      try {
        files = bytes === null ? null : own.runner.inventory(bytes, step, exact);
      } catch {
        // The runner's reader refused the listing: no inventory, the start blocks.
      }
      answers.push(
        files === null
          ? { step: step.id, outcome: 'failed', files: null }
          : { step: step.id, outcome: 'listed', files },
      );
    }
    return answered<'inventory'>({ steps: answers });
  }

  function evidence(
    reportDigest: string | undefined,
    step: StepBody,
    report: string,
    exit: number | null,
  ): PythonStackAnswer<'evidence'> {
    const own = step.class === 'test' ? listingOf(step) : null;
    if (own === null || step.outputs.length !== 1 || step.outputs[0] !== report)
      return refused('invalid_request');
    const bytes = readReport(report);
    const listing = readReport(own.path);
    if (bytes === null || listing === null) return refused('tool_failed');
    if (
      reportDigest !== undefined &&
      createHash('sha256').update(bytes).digest('hex') !== reportDigest
    )
      return refused('invalid_request');
    try {
      return answered<'evidence'>({
        ...(reportDigest === undefined ? {} : { reportDigest }),
        step: step.id,
        ...own.runner.read({
          exact: reportDigest !== undefined,
          report: bytes,
          listing,
          step,
          exit,
        }),
      });
    } catch {
      // The runner's reader refused the report or its listing: no usable result (claim 18).
      return refused('tool_failed');
    }
  }

  return Object.freeze<PythonStack>({
    answer<K extends StackOperation>(
      request: Extract<StackRequest, { operation: K }>,
    ): PythonStackAnswer<K> {
      const any = request as StackRequest;
      switch (any.operation) {
        case 'describe':
          return describe() as PythonStackAnswer<K>;
        case 'layout':
          return layout(any.input.paths) as PythonStackAnswer<K>;
        case 'affected':
          return affected(any.input.changed) as PythonStackAnswer<K>;
        case 'steps':
          return steps(any.input.groups) as PythonStackAnswer<K>;
        case 'inventory':
          return inventory(
            any.version === 2,
            any.input.steps,
            any.input.reports,
          ) as PythonStackAnswer<K>;
        case 'evidence':
          return evidence(
            any.input.reportDigest,
            any.input.step,
            any.input.report,
            any.input.exit,
          ) as PythonStackAnswer<K>;
      }
    },
  });
}

/**
 * Answers one request text with one response text, as the adapter process does between its stdin
 * and stdout. A request the reader refuses is answered `invalid_request`.
 */
export function servePythonRequest(text: string, stack: PythonStack): string {
  const digest = stackRequestDigest(text);
  let request: StackRequest;
  try {
    request = parseStackRequest(text);
  } catch (error) {
    if (!(error instanceof StackProtocolRefusal)) throw error;
    return JSON.stringify({
      protocol: 'temrax-stack',
      version: 1,
      operation: 'describe',
      request: digest,
      outcome: 'refused',
      reason: 'invalid_request',
    });
  }
  const answer = stack.answer(request);
  return JSON.stringify({
    protocol: 'temrax-stack',
    version: request.version,
    operation: request.operation,
    request: digest,
    ...answer,
  });
}
