// An admitted toy plan with everything execution needs: scripted slots whose holds record every
// command they are given (the execution witness), a toy stack adapter that reads toy reports, a
// local evidence store, a journal folder and a toy host. Reports, paths and values are invented.
import '../../../supervisor/test/support/helper-store.ts';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import type { EvidenceStore, StackAdapter, StackResult } from '@temrax/core/evidence';
import type { StepReport } from '@temrax/schema/stack-protocol';
import type { StepBody } from '@temrax/schema/verify';
import type { Hold, RunCommand, RunOptions, RunOutcome, Slots } from '@temrax/slots';
import {
  admitPlan,
  environmentProfileDigest,
  loadJournal,
  localEvidenceStore,
  type AdapterGroup,
  type AdmittedPlan,
  type ExecutionHost,
  type ExecutionInput,
  type Obligation,
  type ToolCommand,
} from '../../src/index.ts';
import { toyWorld, type ToyWorld, type WorldOptions } from './approved.ts';
import { temporaryFolder } from './world.ts';

/** What a scripted command does: its effect on the checkout and what the slot API answers. */
export type Script = (
  call: Witnessed,
  checkout: string,
) => RunOutcome | { readonly throws: unknown } | Promise<RunOutcome | { readonly throws: unknown }>;
/** One command a hold was asked to run: the execution witness. */
export interface Witnessed {
  readonly index: number;
  readonly acquisition: string;
  readonly command: RunCommand;
  /** The step this command belongs to, by its last argument (the toy member or project). */
  readonly member: string;
  /** The run's last journalled dispatch when the command was handed over, read from disk. */
  readonly journal: { readonly sequence: number; readonly terminal: string | null } | null;
}

export const toyEnvironment = Object.freeze({ TOY_PROFILE: 'toy-profile-1' });
/**
 * The toy tools: two small files of their own in `folder`. The toy slot API never starts them, and
 * the profile digest reads every tool file at each binding check, so they are kept small.
 */
export function toyTools(folder: string): ReadonlyMap<string, ToolCommand> {
  const node = join(folder, 'toy-node');
  const compiler = join(folder, 'toy-compiler');
  writeFileSync(node, 'toy node');
  writeFileSync(compiler, 'toy compiler');
  return new Map([
    ['node', { executable: node, args: [] }],
    ['toy-compiler', { executable: compiler, args: ['--toy-compile'] }],
  ]);
}
export const toyHostDigest = 'a'.repeat(64);
export const toyHelper = Object.freeze({ path: 'toy-helper/keeper', sha256: 'b'.repeat(64) });

/** The report of a toy test step: a small JSON document the toy adapter reads. */
export function toyReport(cases: { passed: number; failed: number; skipped?: number }): string {
  return JSON.stringify({
    passed: cases.passed,
    failed: cases.failed,
    skipped: cases.skipped ?? 0,
  });
}
export const reportPath = (step: StepBody) =>
  `.toy-reports/${step.members[0]!.split('/')
    .at(-1)!
    .replace(/\.test\.ts$/u, '')}.json`;

/** A command that ends with `exit` after writing `report` (or nothing) at its report path. */
export function ends(
  exit: number,
  report?: string,
  extra: (checkout: string) => void = () => {},
): Script {
  return (call, checkout) => {
    if (report !== undefined) {
      const path = join(checkout, '.toy-reports', `${call.member}.json`);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, report);
    }
    extra(checkout);
    return { outcome: 'ended', exitCode: exit, output: 'complete', cancel: null };
  };
}

export interface ExecutionWorld {
  readonly world: ToyWorld;
  readonly reports: string;
  readonly admission: AdmittedPlan;
  readonly store: EvidenceStore;
  readonly storeFolder: string;
  readonly journalRoot: string;
  readonly witnessed: Witnessed[];
  readonly released: string[];
  /** Set to make every later hold release throw it. */
  refuseRelease: { error: unknown };
  /** Called while a hold is acquired (the wait), with the request; and the holds' runtime limit. */
  onAcquire: { run: (request: string) => void; deadline: number | null };
  /** The entry an exclusive request's hold names; the window by default. */
  windowEntry: { entry: 'window' | 'load' };
  readonly acquired: { readonly request: string; readonly acquisition: string }[];
  /** Obligations for every admitted step: qualified, with a toy report for test steps. */
  obligations(
    change?: (step: StepBody) => Partial<Pick<Obligation, 'qualification' | 'report'>>,
  ): Obligation[];
  /** The execution input with scripted slots: `scripts` by member (`build` for the build step). */
  input(
    scripts: Readonly<Record<string, Script | readonly Script[]>>,
    overrides?: Partial<ExecutionInput>,
  ): ExecutionInput;
  stepOf(member: string): StepBody;
}

const memberOf = (step: StepBody) =>
  step.class === 'build'
    ? 'build'
    : step.command.args
        .at(-1)!
        .split('/')
        .at(-1)!
        .replace(/\.test\.ts$/u, '');

/** The toy adapter: `evidence` reads the toy report at its path in the checkout. */
export function toyAdapter(
  checkout: string,
  answer?: (step: StepBody) => StackResult<'evidence'> | null,
): StackAdapter {
  const unused = () => Promise.reject(new Error('not used by execution'));
  return {
    describe: unused,
    layout: unused,
    affected: unused,
    steps: unused,
    inventory: unused,
    async evidence(step, report, _exit, reportDigest) {
      const scripted = answer?.(step);
      if (scripted) return scripted;
      const file = join(checkout, ...report.split('/'));
      if (!existsSync(file)) return { outcome: 'invalid', reason: 'transport_failed' };
      let cases: { passed: number; failed: number; skipped: number };
      try {
        cases = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return { outcome: 'refused', reason: 'tool_failed' };
      }
      const total = cases.passed + cases.failed + cases.skipped;
      return {
        outcome: 'answered',
        output: {
          step: step.id,
          cases: { total, ...cases },
          ...(reportDigest ? { reportDigest } : {}),
          files: [
            {
              path: step.members[0]!,
              testKind: step.testKind!,
              cases: total,
              failed: cases.failed,
              ...(reportDigest
                ? {
                    detail: ['a', 'b', 'c'].map((name, i) => ({
                      id: name.repeat(64),
                      outcome: i < cases.failed ? ('failed' as const) : ('passed' as const),
                    })),
                  }
                : {}),
            },
          ],
          fingerprint: step.needs.capture ? 'c'.repeat(64) : null,
          images:
            step.needs.capture && cases.passed > 0
              ? [{ case: 'd'.repeat(64), capture: 'f'.repeat(64) }]
              : [],
        },
      };
    },
  };
}

export async function executionWorld(
  context: TestContext,
  options: WorldOptions & {
    readonly externalReports?: boolean;
    readonly environment?: Readonly<Record<string, string>>;
  } = {},
): Promise<ExecutionWorld> {
  const environment = options.environment ?? toyEnvironment;
  const tools = toyTools(temporaryFolder(context, 'tools'));
  const world = await toyWorld(context, {
    ...options,
    profile: options.profile ?? environmentProfileDigest(environment, tools),
  });
  const admitted = await admitPlan(world.admission());
  if (admitted.outcome !== 'admitted')
    throw new Error(`toy plan not admitted: ${admitted.outcome}`);
  const storeFolder = temporaryFolder(context, 'evidence');
  const store = localEvidenceStore(storeFolder);
  const journalRoot = join(temporaryFolder(context, 'journal'), 'runs');
  const witnessed: Witnessed[] = [];
  const released: string[] = [];
  const refuseRelease: { error: unknown } = { error: undefined };
  const onAcquire: ExecutionWorld['onAcquire'] = { run: () => {}, deadline: null };
  const windowEntry: ExecutionWorld['windowEntry'] = { entry: 'window' };
  const acquired: { request: string; acquisition: string }[] = [];
  const checkout = world.toy.repository;
  const reports = options.externalReports
    ? realpathSync.native(temporaryFolder(context, 'reports'))
    : checkout;
  const obligations: ExecutionWorld['obligations'] = (change = () => ({})) =>
    admitted.steps.map((step) => ({
      step,
      qualification: { outcome: 'qualified', reason: null },
      report:
        step.class === 'test'
          ? ({ path: reportPath(step), stdout: false } satisfies StepReport)
          : null,
      ...change(step),
    }));
  const run = '0123456789abcdef0123456789abcdef';
  // A toy clock that moves on by a millisecond at every reading, across all runs of the world.
  let clock = 0;
  const input: ExecutionWorld['input'] = (scripts, overrides = {}) => {
    const queues = new Map(
      Object.entries(scripts).map(([member, script]) => [
        member,
        Array.isArray(script) ? [...(script as Script[])] : [script as Script],
      ]),
    );
    let holds = 0;
    const slots: Slots = {
      async acquire(request) {
        const acquisition = (++holds).toString(16).padStart(32, '0');
        acquired.push({ request: request.request, acquisition });
        onAcquire.run(request.request);
        const hold: Hold = {
          acquisition,
          entry: request.request === 'exclusive' ? windowEntry.entry : 'load',
          slots: request.request === 'exclusive' ? [] : [1],
          deadline: onAcquire.deadline ?? Date.now() + 60000,
          environment: {},
          async run(command: RunCommand, _options?: RunOptions) {
            const member = command.args
              .at(-1)!
              .split('/')
              .at(-1)!
              .replace(/\.test\.ts$/u, '');
            const key = command.args.includes('--toy-compile') ? 'build' : member;
            let journal: Witnessed['journal'] = null;
            try {
              const last = loadJournal(journalRoot, run).dispatches.at(-1);
              if (last)
                journal = { sequence: last.sequence, terminal: last.terminal?.entry ?? null };
            } catch {
              journal = null;
            }
            const call = { index: witnessed.length, acquisition, command, member: key, journal };
            witnessed.push(call);
            const queue = queues.get(key);
            const script = queue && queue.length > 1 ? queue.shift()! : queue?.[0];
            if (script === undefined) throw new Error(`no script for ${key}`);
            const answer = await script(call, key === 'build' ? checkout : reports);
            if ('throws' in answer) throw answer.throws;
            return answer;
          },
          async cancelRequested() {
            return false;
          },
          async release() {
            if (refuseRelease.error !== undefined) throw refuseRelease.error;
            released.push(acquisition);
          },
        };
        return hold;
      },
      status: () => Promise.reject(new Error('not used')),
      cancel: () => Promise.reject(new Error('not used')),
      reap: () => Promise.reject(new Error('not used')),
      operatorRelease: () => Promise.reject(new Error('not used')),
    };
    const host: ExecutionHost = {
      platform: 'linux',
      arch: 'x64',
      host: toyHostDigest,
      helper: () => toyHelper,
      policy: () => null,
    };
    return {
      run,
      admission: admitted,
      obligations: obligations(),
      checkout: { repository: checkout, git: world.toy.git },
      adapter: toyAdapter(reports),
      reports: options.externalReports
        ? { root: reports, bind: (_root, { step }) => step.command.args }
        : undefined,
      slots,
      tools,
      environment,
      store,
      journal: journalRoot,
      host,
      now: () => new Date(Date.parse('2026-12-04T10:00:00.000Z') + clock++),
      ...overrides,
    };
  };
  const stepOf = (member: string) => {
    const found = admitted.steps.find((step) => memberOf(step) === member);
    if (!found) throw new Error(`no toy step ${member}`);
    return found;
  };
  return {
    world,
    reports,
    admission: admitted,
    store,
    storeFolder,
    journalRoot,
    witnessed,
    released,
    refuseRelease,
    onAcquire,
    windowEntry,
    acquired,
    obligations,
    input,
    stepOf,
  };
}

/** The toy groups with one more test step bound to an acceptance criterion. */
export function groupsWithCriterion(groups: readonly AdapterGroup[]): AdapterGroup[] {
  return groups.map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, criteria: ['toy-criterion'] })),
        }
      : group,
  );
}

/**
 * A fresh folder below the temporary folder, in its long path form, that on Windows only the user
 * may write to, as the supervisor requires of the folders it builds its helper in.
 */
export function ownedFolder(context: TestContext, prefix: string): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  context.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  if (process.platform === 'win32') {
    const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);
    const sid = /"(S-1-[0-9-]+)"\s*$/iu.exec(
      execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    )![1]!;
    execFileSync(
      system('icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      {
        stdio: 'ignore',
        windowsHide: true,
      },
    );
  }
  return folder;
}
