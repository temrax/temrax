// The scenarios of the release-rule Gegenprobe (claim 9) as supervisor behaviour. The oracle in
// `../fixtures/release-oracle.json` was written from record 0007, REQ-SUP-001 to -005 and claim 9
// alone, over `../fixtures/release-oracle-scenarios.md`, without the implementation. Every value
// here is invented; the helper failures come from the product's own classifier.
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCause, classifyHelper, HelperFailure, LaunchUnconfirmed } from '../../src/helper.ts';
import type { CallReport } from '../../src/helper.ts';
import type { Command, State, Ticket } from '../../src/windows/index.ts';
import { devicePath } from './inject.ts';

export type OracleClass =
  'policy_blocked' | 'helper_start_failed' | 'end_unconfirmed' | 'job_result' | 'launch_refused';
export interface OracleCase {
  readonly id: string;
  readonly release: boolean;
  readonly class: OracleClass;
}

export function oracleCases(): OracleCase[] {
  const text = readFileSync(new URL('../fixtures/release-oracle.json', import.meta.url), 'utf8');
  return (JSON.parse(text) as { cases: OracleCase[] }).cases;
}

export const confirmedEnd: State = {
  state: 'confirmed-end',
  root: { pid: 17, created: 'fixture-birth' },
  exitCode: 0,
  output: 'complete',
  lostBytes: 0,
};
const neverStarted: CallReport = {
  error: Object.assign(new Error('fixture refusal'), { code: 'UNKNOWN', errno: -4094 }),
};

// A failed call of a fixture helper file, classified while the Code Integrity log answers `log`.
function classified(report: CallReport, log: (helper: string, flat: string) => string | Error) {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-release-scenario-'));
  const helper = join(folder, 'keeper.exe');
  writeFileSync(helper, 'fixture helper');
  const flat = createHash('sha256').update('fixture helper').digest('hex');
  const original = childProcess.execFileSync;
  childProcess.execFileSync = ((file: string, ...rest: unknown[]) => {
    if (!String(file).toLowerCase().endsWith('\\wevtutil.exe'))
      return (original as (...args: unknown[]) => unknown)(file, ...rest);
    const answer = log(helper, flat);
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    return classifyHelper(callCause('birth', helper, report), Date.now());
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
    rmSync(folder, { recursive: true, force: true });
  }
}
const noRecord = () => '';
const blockRecord = (helper: string, flat: string) =>
  `<Event><System><EventID>3077</EventID><TimeCreated SystemTime='${new Date().toISOString()}'/>` +
  `<EventRecordID>5</EventRecordID></System><EventData>` +
  `<Data Name='File Name'>${devicePath(helper)}</Data>` +
  `<Data Name='Status'>0xc0e90002</Data><Data Name='SHA256 Flat Hash'>${flat}</Data>` +
  `<Data Name='PolicyName'>FixturePolicy</Data><Data Name='PolicyGUID'>{fixture}</Data>` +
  `</EventData></Event>`;
const refused = () => classified(neverStarted, noRecord);
const exited = (status: number) => classified({ status }, noRecord);

export interface Scenario {
  /** What `start` answers for the ticket it would reserve: a ticket, or an error to throw. */
  readonly start: (ticket: Ticket) => Ticket | Error;
  /** The states `inspect` and `cancel` report in turn; the last one repeats. */
  readonly states: readonly State[];
  /** Whether the start reserves a generation in the job directory. */
  readonly reserves: boolean;
  /** Why the scenario cannot occur on this platform. */
  readonly skip: string | false;
}

const scenarios: Record<string, () => Omit<Scenario, 'skip'> & { skip?: string | false }> = {
  S01: () => ({ start: refused, states: [], reserves: false }),
  S02: () => ({
    start: () => classified(neverStarted, blockRecord),
    states: [],
    reserves: false,
    skip: process.platform !== 'win32' && 'Linux keeps no policy record: the class never occurs',
  }),
  S03: () => ({
    start: () => classified(neverStarted, () => new Error('fixture: log unreadable')),
    states: [],
    reserves: false,
  }),
  S04: () => ({ start: () => exited(4), states: [], reserves: false }),
  S05: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, refused()),
    states: [{ state: 'launch-failed' }],
    reserves: true,
  }),
  S06: () => {
    const failure = refused();
    return {
      start: (ticket) => new LaunchUnconfirmed(ticket, failure),
      states: [{ state: 'unconfirmed', reason: 'identity-unavailable', helper: failure.record }],
      reserves: true,
    };
  },
  S07: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, refused()),
    states: [{ state: 'unconfirmed', reason: 'starting' }, { state: 'stop-requested' }],
    reserves: true,
  }),
  S08: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, exited(2)),
    states: [{ state: 'crash-cleanup' }],
    reserves: true,
  }),
  S09: () => {
    const cleanup = refused();
    return {
      start: (ticket) => new LaunchUnconfirmed(ticket, exited(2)),
      states: [{ state: 'unconfirmed', reason: 'cleanup-pending', helper: cleanup.record }],
      reserves: true,
    };
  },
  S10: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, exited(2)),
    states: [{ state: 'unconfirmed', reason: 'keeper-lost' }],
    reserves: true,
  }),
  S11: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, exited(0)),
    states: [confirmedEnd],
    reserves: true,
  }),
  S12: () => {
    const failure = refused();
    return {
      start: (ticket) => ticket,
      states: [
        { state: 'running', root: { pid: 17, created: 'fixture-birth' } },
        { state: 'unconfirmed', reason: 'identity-unavailable', helper: failure.record },
      ],
      reserves: true,
    };
  },
  S13: () => {
    const failure = refused();
    return {
      // The earlier job holds the job directory; the new start is refused as occupied.
      start: () => Object.assign(new Error('occupied'), { helper: failure.record }),
      states: [{ state: 'unconfirmed', reason: 'identity-unavailable', helper: failure.record }],
      reserves: true,
    };
  },
  S14: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, new Error('setup-failed Win32Exception -1')),
    states: [{ state: 'launch-failed' }],
    reserves: true,
  }),
  S15: () => ({
    start: (ticket) => new LaunchUnconfirmed(ticket, new Error('launch-timeout')),
    states: [{ state: 'reserved' }],
    reserves: true,
  }),
};

export function scenario(id: string): Scenario {
  const built = scenarios[id]!();
  return { ...built, skip: built.skip ?? false };
}

/** A supervisor of one job directory that behaves as `scenario` says; `settle` ends the job. */
export function scenarioSupervisor(behaviour: Scenario) {
  let states = [...behaviour.states];
  let reserved: Ticket | undefined;
  let read = 0;
  const next = (): State =>
    states[Math.min(read++, states.length - 1)] ?? { state: 'unconfirmed', reason: 'unknown' };
  return {
    settle(state: State) {
      states = [state];
      read = 0;
    },
    async start(slot: string, command: Command): Promise<Ticket> {
      // The job writes nothing; its output channels close at once.
      command.capture?.closed();
      const ticket = reserved ?? { slot, generation: 1, token: randomUUID() };
      if (behaviour.reserves) reserved = ticket;
      const answer = behaviour.start(ticket);
      if (answer instanceof Error) throw answer;
      return answer;
    },
    inspect: next,
    cancel: next,
    recover: () => reserved,
  };
}

export { HelperFailure };
