// `stack-node`: the stack adapter for Node projects (REQ-STACK-001, record 0004). It answers one
// stack-protocol request about the checkout it runs in, with the runner plugins the entry layer
// composed into it. It starts no process: every command it proposes is data the core runs
// through the supervisor with the project's own Node and compiler (REQ-STACK-004, -007).
//
// Tier 1 (generic execution, REQ-STACK-003): every change affects the whole suite of every runner,
// so the plan is the whole suite; the adapter offers no reuse. Unmapped changed paths are named.
// The build and static steps are fixed steps: the type check wherever the project has a TypeScript
// configuration, and the build, format check and lint the trusted configuration requires.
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
import { readWorkspaces } from '@temrax/core/workspaces';
import { checkSteps, type CheckKind, type WorkspaceFolders } from './checks.ts';
import { classifyPath, pathClasses } from './layout.ts';
import { obligationOf, type StackRunner } from './runners.ts';
import { listingPath, reportOf, reportPath, testStep } from './steps.ts';

export { classifyPath, pathClasses } from './layout.ts';
export type { PathClass } from './layout.ts';
export { findProjectCompiler, isInside } from './compiler.ts';
export type { ProjectCompiler } from './compiler.ts';
export { listingPath, reportOf, reportPath, testStep } from './steps.ts';
export { checkKinds, checkSteps, isCheckKind } from './checks.ts';
export {
  baseVersion,
  bindLaunchers,
  launcherIdentity,
  launcherTool,
  projectLockfile,
  projectTools,
} from './launchers.ts';
export type {
  IdentityRead,
  LauncherBinding,
  LauncherIdentity,
  LauncherOutcome,
} from './launchers.ts';
export { readLockfile } from './lockfile.ts';
export type { Lockfile, LockfileGap, LockfileRead } from './lockfile.ts';
export type {
  CheckInput,
  CheckKind,
  CheckRefusalReason,
  CheckSteps,
  WorkspaceFolders,
} from './checks.ts';
export { readBuildConfiguration } from './build-configuration.ts';
export type { BuildConfiguration, BuildConfigurationGap } from './build-configuration.ts';
export { obligationOf } from './runners.ts';
export type { RunnerObligation, RunnerReport, RunnerTests, StackRunner } from './runners.ts';

export const nodeStackName = 'node';
export const nodeStackVersion = 1;
/** At most this many members per step of a runner that names them, below a command's 1024 arguments. */
export const membersPerStep = 1000;
/** At most this many members in one step (the step's own bound). */
export const maximumMembers = 4096;

export type NodeStackAnswer<K extends StackOperation> =
  | { readonly outcome: 'answered'; readonly output: StackOutputs[K] }
  | { readonly outcome: 'refused'; readonly reason: StackRefusalReason };

export interface NodeStackOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
  /** The verifier owns this directory. The protocol only carries logical paths. */
  readonly reportRoot?: string;
  readonly runners: readonly StackRunner[];
  /**
   * The check kinds the trusted configuration requires (`evidence.stack.checks`, read from the
   * base, claim 11), none by default. The candidate never adds or removes one.
   */
  readonly checks?: readonly CheckKind[];
  /**
   * The project's workspace folders; by default the workspace declaration reader's answer for the
   * checkout (`projectWorkspaces`).
   */
  readonly workspaces?: (root: string) => WorkspaceFolders;
}

/** A runner that cannot read the project, with the reason it names (`null` when it names none). */
export interface RunnerDiagnosis {
  readonly runner: string;
  readonly reason: string | null;
}

/**
 * The workspace folders of the project at `root` as the workspace declaration reader gives them:
 * its members, none without a declaration, `unknown` when it did not read the declaration
 * completely.
 */
export function projectWorkspaces(root: string): WorkspaceFolders {
  const read = readWorkspaces(root);
  if (read.outcome === 'unknown') return { outcome: 'unknown', reason: read.reason };
  return { outcome: 'found', folders: read.outcome === 'found' ? read.members : [] };
}

export interface NodeStack {
  answer<K extends StackOperation>(
    request: Extract<StackRequest, { operation: K }>,
  ): NodeStackAnswer<K>;
  /**
   * The runners that cannot read the project and why, sorted by runner: the operator's view of an
   * `unavailable` answer, which the protocol itself carries without a reason.
   */
  diagnose(): readonly RunnerDiagnosis[];
}

const refused = (reason: StackRefusalReason) => ({ outcome: 'refused', reason }) as const;
const answered = <K extends StackOperation>(output: StackOutputs[K]) =>
  ({ outcome: 'answered', output }) as const;
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/** Whether the runner's obligations over `members` are some, each with a member. */
function coversEveryObligation(runner: StackRunner, members: readonly string[]): boolean {
  const obligations = runner.obligations(members);
  return obligations.length > 0 && obligations.every((part) => part.members.length > 0);
}

/**
 * The test files each runner owns, or `null` when a runner cannot read the project or a file has
 * no single owner. A definite claim takes a file from a runner that only offers it as a candidate;
 * two definite claims, or two candidates without one, leave the file without a command.
 */
function ownedTests(
  runners: readonly StackRunner[],
): ReadonlyMap<string, readonly string[]> | null {
  const definite = new Map<string, string>();
  const candidates = new Map<string, string[]>();
  const offeredBy = new Map<string, number>();
  for (const runner of runners) {
    const found = runner.tests();
    if (found.outcome !== 'found') return null;
    if (runner.wholeSuite) offeredBy.set(runner.runner, found.files.length);
    for (const file of found.files)
      if (found.definite) {
        if (definite.has(file)) return null;
        definite.set(file, runner.runner);
      } else candidates.set(file, [...(candidates.get(file) ?? []), runner.runner]);
  }
  const owned = new Map<string, string[]>(runners.map((runner) => [runner.runner, []]));
  for (const [file, runner] of definite) owned.get(runner)!.push(file);
  for (const [file, offered] of candidates) {
    if (definite.has(file)) continue;
    if (offered.length !== 1) return null;
    owned.get(offered[0]!)!.push(file);
  }
  // A whole-suite runner that offered files but keeps none, or keeps none for one of its
  // obligations (a workspace member's suite), would run a suite no step lists: its own
  // configuration may still select files of its own, so the suite is unknown.
  for (const runner of runners) {
    const offered = offeredBy.get(runner.runner) ?? 0;
    const kept = owned.get(runner.runner)!;
    if (offered > 0 && (kept.length === 0 || !coversEveryObligation(runner, kept))) return null;
  }
  return new Map([...owned].map(([runner, files]) => [runner, [...files].sort()]));
}

function chunks(members: readonly string[]): readonly (readonly string[])[] {
  const parts: string[][] = [];
  for (let start = 0; start < members.length; start += membersPerStep)
    parts.push(members.slice(start, start + membersPerStep));
  return parts;
}

export function nodeStack(options: NodeStackOptions): NodeStack {
  const { root } = options;
  const runners = new Map(options.runners.map((runner) => [runner.runner, runner]));
  const ordered = [...runners.values()].sort((a, b) => (a.runner < b.runner ? -1 : 1));

  function describe(): NodeStackAnswer<'describe'> {
    const fixed = checkSteps({
      root,
      required: options.checks ?? [],
      workspaces: (options.workspaces ?? projectWorkspaces)(root),
    });
    if (fixed.outcome !== 'found') return refused('unavailable');
    return answered<'describe'>({
      adapter: nodeStackName,
      adapterVersion: nodeStackVersion,
      pathClasses: [...pathClasses],
      testKinds: sorted(ordered.map((runner) => runner.testKind)),
      runners: ordered.map(({ runner, runnerVersion }) => ({ runner, runnerVersion })),
      riskClasses: [],
      fixed: fixed.steps,
    });
  }

  function layout(paths: readonly string[]): NodeStackAnswer<'layout'> {
    const tests = ownedTests(ordered);
    if (tests === null) return refused('unavailable');
    const all = new Set([...tests.values()].flat());
    return answered<'layout'>({
      classes: paths.map((path) => ({ path, class: classifyPath(path, all) })),
    });
  }

  function affected(changed: readonly string[]): NodeStackAnswer<'affected'> {
    const tests = ownedTests(ordered);
    if (tests === null) return refused('unavailable');
    const owner = new Map<string, StackRunner>();
    for (const runner of ordered)
      for (const file of tests.get(runner.runner)!) owner.set(file, runner);
    // An empty suite is no selection, never a passing one.
    if (owner.size === 0) return refused('unavailable');
    const all = new Set(owner.keys());
    return answered<'affected'>({
      tests: sorted(all).map((path) => ({ path, testKind: owner.get(path)!.testKind })),
      groups: ordered
        .filter((runner) => tests.get(runner.runner)!.length > 0)
        .map((runner) => ({ group: runner.runner, members: tests.get(runner.runner)! })),
      unknown: sorted(changed.filter((path) => classifyPath(path, all) === null)),
    });
  }

  function steps(
    groups: readonly { readonly group: string; readonly members: readonly string[] }[],
  ): NodeStackAnswer<'steps'> {
    const tests = ownedTests(ordered);
    if (tests === null) return refused('unavailable');
    const answers: StackOutputs['steps']['steps'][number][] = [];
    for (const { group, members } of groups) {
      // A group is the suite of one runner; members it does not own are not its obligation.
      const runner = runners.get(group);
      const owned = runner === undefined ? null : new Set(tests.get(group));
      if (runner === undefined || members.length === 0 || members.some((path) => !owned!.has(path)))
        return refused('invalid_request');
      // A runner that runs its whole suite answers only for all of it, in one step per obligation.
      if (runner.wholeSuite) {
        if (members.length !== owned!.size) return refused('invalid_request');
        if (members.length > maximumMembers) return refused('unavailable');
        if (!coversEveryObligation(runner, members)) return refused('unavailable');
      }
      for (const obligation of runner.obligations(members)) {
        const base = obligation.name === '' ? group : `${group}-${obligation.name}`;
        const parts = runner.wholeSuite ? [obligation.members] : chunks(obligation.members);
        for (const [index, part] of parts.entries()) {
          const label = parts.length === 1 ? base : `${base}-${index + 1}`;
          const share = { ...obligation, members: part };
          const step: StepDraft = testStep(runner, label, share);
          const report = reportPath(label, runner.reportExtension, obligation.folder);
          answers.push({
            group,
            step,
            qualification: runner.qualify(step),
            listing: runner.listing(share, listingPath(report)!),
            report: { path: report, stdout: runner.reportsOnStdout },
          });
        }
      }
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

  function inventory(
    exact: boolean,
    requested: readonly StepBody[],
    reports: readonly { readonly step: string; readonly report: string }[],
  ): NodeStackAnswer<'inventory'> {
    const listed = new Map(reports.map((entry) => [entry.step, entry.report]));
    const answers: StepInventory[] = [];
    for (const step of requested) {
      // A build or static step has no cases to list; only a listing report makes a step listed.
      if (step.class !== 'test') {
        answers.push({ step: step.id, outcome: 'not_listable', files: null });
        continue;
      }
      const runner = step.runner === null ? undefined : runners.get(step.runner);
      const report = reportOf(step);
      const expected = report === null ? null : listingPath(report);
      if (runner === undefined || expected === null) return refused('invalid_request');
      const path = listed.get(step.id);
      if (runner.listing(obligationOf(step), expected) === null || path === undefined) {
        answers.push({ step: step.id, outcome: 'not_listable', files: null });
        continue;
      }
      // The listing is read where the step's identity puts it, never where a label points.
      if (path !== expected) return refused('invalid_request');
      const bytes = readReport(path);
      let files: readonly InventoryFile[] | null = null;
      try {
        files = bytes === null ? null : runner.inventory(bytes, step, exact);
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
  ): NodeStackAnswer<'evidence'> {
    const runner = step.runner === null ? undefined : runners.get(step.runner);
    const listingFile = listingPath(report);
    if (runner === undefined || reportOf(step) !== report || listingFile === null)
      return refused('invalid_request');
    const bytes = readReport(report);
    if (bytes === null) return refused('tool_failed');
    const outputs: Uint8Array[] = [];
    for (const output of step.outputs.filter((path) => path !== report)) {
      const written = readReport(output);
      if (written === null) return refused('tool_failed');
      outputs.push(written);
    }
    // A runner with a list mode reads its report against the listing the core ran before, found
    // where the step's report path puts it.
    const listing =
      runner.listing(obligationOf(step), listingFile) === null ? null : readReport(listingFile);
    if (
      reportDigest !== undefined &&
      createHash('sha256').update(bytes).digest('hex') !== reportDigest
    )
      return refused('invalid_request');
    try {
      return answered<'evidence'>({
        ...(reportDigest === undefined ? {} : { reportDigest }),
        step: step.id,
        ...runner.read({
          exact: reportDigest !== undefined,
          report: bytes,
          outputs,
          listing,
          step,
          exit,
        }),
      });
    } catch {
      // The runner's reader refused the report: no usable result (claim 18).
      return refused('tool_failed');
    }
  }

  return Object.freeze<NodeStack>({
    answer<K extends StackOperation>(
      request: Extract<StackRequest, { operation: K }>,
    ): NodeStackAnswer<K> {
      const any = request as StackRequest;
      switch (any.operation) {
        case 'describe':
          return describe() as NodeStackAnswer<K>;
        case 'layout':
          return layout(any.input.paths) as NodeStackAnswer<K>;
        case 'affected':
          return affected(any.input.changed) as NodeStackAnswer<K>;
        case 'steps':
          return steps(any.input.groups) as NodeStackAnswer<K>;
        case 'inventory':
          return inventory(
            any.version === 2,
            any.input.steps,
            any.input.reports,
          ) as NodeStackAnswer<K>;
        case 'evidence':
          return evidence(
            any.input.reportDigest,
            any.input.step,
            any.input.report,
            any.input.exit,
          ) as NodeStackAnswer<K>;
      }
    },
    diagnose(): readonly RunnerDiagnosis[] {
      return ordered.flatMap((runner) => {
        const found = runner.tests();
        return found.outcome === 'unknown'
          ? [{ runner: runner.runner, reason: found.reason ?? null }]
          : [];
      });
    },
  });
}

/**
 * Answers one request text with one response text, as the adapter process does between its stdin
 * and stdout. A request the reader refuses is answered `invalid_request`.
 */
export function serveStackRequest(text: string, stack: NodeStack): string {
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
