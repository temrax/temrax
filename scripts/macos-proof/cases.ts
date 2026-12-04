// The contract cases on one mechanism; every checkpoint is compared with the contract-only oracle
// (`oracle.json`, written from record 0007, REQ-SUP and claim 9 before the keeper existed).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { info, until } from './facts.ts';
import { fixture, observe } from './process-table.ts';
import {
  cancel,
  deadlineOf,
  folderOf,
  inspect,
  keeperGone,
  reap,
  recover,
  retire,
  start,
  terminal,
} from './supervision.ts';
import type { LostReply, Mode, State, Ticket, Tools } from './supervision.ts';

type Outcome = 'confirmed-end' | 'unconfirmed' | 'not-ended' | 'launch-failed';
type Replacement = 'refused' | 'permitted' | 'not attempted';
interface Expected {
  readonly id: string;
  readonly allowed: readonly string[];
  readonly required: string | null;
  readonly replacement: string;
}
const oracle = JSON.parse(
  readFileSync(fileURLToPath(new URL('./oracle.json', import.meta.url)), 'utf8'),
) as { cases: { id: string; checkpoints: Expected[] }[] };

function expected(caseId: string, checkpoint: string): Expected {
  const found = oracle.cases
    .find((entry) => entry.id === caseId)
    ?.checkpoints.find((entry) => entry.id === checkpoint);
  if (!found) throw new Error('No oracle entry for ' + caseId + '/' + checkpoint);
  return found;
}

export interface Row {
  readonly case: string;
  readonly checkpoint: string;
  readonly expected: Omit<Expected, 'id'>;
  readonly observed: {
    readonly state: string;
    readonly reason?: string;
    readonly outcome: Outcome | Replacement;
    readonly living: readonly string[];
    readonly replacement: Replacement;
    readonly replacementRuns?: number;
  };
  /** Whether the replacement rule of the checkpoint was exercised; an untested rule never passes. */
  readonly replacementTested: boolean;
  /** The outcome is allowed and required, and a tested replacement rule held. */
  readonly pass: boolean;
  readonly note?: string;
}

/** A held checkpoint counts only with the keeper stopped in time and the whole tree listed. */
function heldCounts(
  held: { readonly inTime: boolean; readonly tree: readonly string[] },
  living: readonly string[],
): boolean {
  return held.inTime && [...living].sort().join(',') === [...held.tree].sort().join(',');
}

function outcomeOf(state: State): Outcome {
  if (state.state === 'confirmed-end' || state.state === 'crash-cleanup') return 'confirmed-end';
  if (state.state === 'unconfirmed') return 'unconfirmed';
  if (state.state === 'launch-failed') return 'launch-failed';
  return 'not-ended';
}

/** The replacement result the oracle's rule demands at an observed outcome. */
function wantedReplacement(rule: string, outcome: Outcome): 'refused' | 'permitted' {
  if (rule === 'refused' || rule === 'permitted') return rule;
  return outcome === 'confirmed-end' ? 'permitted' : 'refused';
}

class Scenario {
  readonly folder: string;
  readonly slot: string;
  readonly run = randomUUID();
  readonly tickets: Ticket[] = [];
  readonly violations: string[] = [];
  readonly tools: Tools;
  readonly mode: Mode;
  readonly name: string;
  readonly rows: Row[];

  constructor(tools: Tools, mode: Mode, base: string, name: string, rows: Row[]) {
    this.tools = tools;
    this.mode = mode;
    this.name = name;
    this.rows = rows;
    this.folder = join(base, name);
    this.slot = join(this.folder, 'slot');
    mkdirSync(this.folder, { recursive: true });
  }

  command(role: string, timeoutMs = 60000, run = this.run) {
    return {
      program: process.execPath,
      args: [fixture, this.folder, run, role],
      cwd: this.folder,
      timeoutMs,
    };
  }
  signal(...names: string[]) {
    for (const name of names) writeFileSync(join(this.folder, name), '');
  }
  living(): string[] {
    return [...observe(this.run).keys()].sort();
  }
  async waitLiving(roles: readonly string[], message: string) {
    const wanted = [...roles].sort().join(',');
    await until(() => this.living().join(',') === wanted, message + ' (' + this.living() + ')');
  }
  async start(role: string, timeoutMs?: number) {
    const ticket = await start(this.tools, this.slot, this.mode, this.command(role, timeoutMs));
    this.tickets.push(ticket);
    return ticket;
  }
  /** Samples state, then the process table: a confirmed end while a job process lives is noted. */
  async watch(ticket: Ticket, milliseconds: number, untilTerminal: boolean): Promise<State> {
    const deadline = Date.now() + milliseconds;
    for (;;) {
      const state = inspect(this.tools, ticket);
      const living = this.living();
      if (outcomeOf(state) === 'confirmed-end' && living.length > 0) {
        const violation = this.name + ': ' + state.state + ' while ' + living + ' lived';
        if (!this.violations.includes(violation)) this.violations.push(violation);
      }
      if ((untilTerminal && terminal(state)) || Date.now() >= deadline) return state;
      await delay(50);
    }
  }
  /** Stops the keeper and returns when the kernel reports it stopped, with the time it saw that. */
  async hold(ticket: Ticket): Promise<{ readonly keeper: number; readonly stoppedAt: number }> {
    const keeper = keeperPid(ticket);
    process.kill(keeper, 'SIGSTOP');
    // proc_bsdinfo status 4 is SSTOP.
    await until(() => info(this.tools.helper, keeper).status === 4, 'Keeper did not stop', 2000);
    return { keeper, stoppedAt: Date.now() };
  }
  runs(): number {
    const file = join(this.folder, 'replacement-runs');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').length - 1 : 0;
  }
  async tryReplacement(): Promise<{ result: 'refused' | 'permitted'; runs: number }> {
    const before = this.runs();
    let ticket: Ticket;
    try {
      ticket = await start(
        this.tools,
        this.slot,
        this.mode,
        this.command('marker', 20000, randomUUID()),
      );
    } catch (error) {
      if ((error as Error).message !== 'occupied') throw error;
      return { result: 'refused', runs: this.runs() - before };
    }
    this.tickets.push(ticket);
    await until(() => terminal(inspect(this.tools, ticket)), 'Replacement without an end');
    return { result: 'permitted', runs: this.runs() - before };
  }
  async checkpoint(
    ticket: Ticket,
    checkpoint: string,
    options: {
      attempt: boolean;
      state?: State;
      note?: string;
      /** For a held checkpoint: whether the keeper was proven stopped in time, and the tree. */
      held?: { readonly inTime: boolean; readonly tree: readonly string[] };
    },
  ) {
    const state = options.state ?? inspect(this.tools, ticket);
    // The attempt follows the state read at once; the listing comes after it.
    const replacement = options.attempt
      ? await this.tryReplacement()
      : { result: 'not attempted' as const, runs: 0 };
    const living = this.living();
    const { id, ...rule } = expected(this.name, checkpoint);
    const outcome = outcomeOf(state);
    const wanted = wantedReplacement(rule.replacement, outcome);
    // A replacement is permitted only after the lock read a terminal state. Permitted where the
    // checkpoint's own state was not terminal means the job ended between the two reads: the rule
    // at this checkpoint is then untested, and an untested rule never passes.
    const endedBetween =
      replacement.result === 'permitted' && wanted === 'refused' && !terminal(state);
    const replacementTested = replacement.result !== 'not attempted' && !endedBetween;
    const replacementHeld =
      replacementTested &&
      replacement.result === wanted &&
      replacement.runs === (wanted === 'permitted' ? 1 : 0);
    // A held checkpoint counts only when the keeper was stopped in time and the independent
    // listing still shows the whole tree.
    const heldAsNamed = !options.held || heldCounts(options.held, living);
    const notes = [
      ...(options.note ? [options.note] : []),
      ...(heldAsNamed ? [] : ['the keeper was not held in time or the tree was not alive']),
      ...(endedBetween ? ['the job ended between the state read and the replacement attempt'] : []),
    ];
    this.rows.push({
      case: this.name,
      checkpoint: id,
      expected: rule,
      observed: {
        state: state.state,
        ...('reason' in state ? { reason: state.reason } : {}),
        outcome,
        living,
        replacement: replacement.result,
        ...(options.attempt ? { replacementRuns: replacement.runs } : {}),
      },
      replacementTested,
      pass:
        rule.allowed.includes(outcome) &&
        (rule.required === null || rule.required === outcome) &&
        replacementHeld &&
        heldAsNamed,
      ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
    });
  }
  async cleanup(): Promise<string[]> {
    this.signal('stop');
    const leaks: string[] = [];
    try {
      await until(() => this.living().length === 0, 'Fixture survived the stop');
    } catch {
      for (const [role, process_] of observe(this.run)) {
        leaks.push(this.name + ': ' + role);
        try {
          process.kill(process_.pid, 'SIGKILL');
        } catch {}
      }
    }
    for (const ticket of this.tickets) {
      const deadline = Date.now() + 10000;
      while (
        !terminal(inspect(this.tools, ticket)) &&
        !keeperGone(this.tools, ticket) &&
        Date.now() < deadline
      )
        await delay(50);
      retire(this.tools, ticket);
    }
    return leaks;
  }
}

/** The PID the keeper bound the job with. */
function keeperPid(ticket: Ticket): number {
  const pid = Number(readFileSync(join(folderOf(ticket), 'keeper'), 'utf8').split('\n')[1]);
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('No keeper PID');
  return pid;
}

/** Tree of every case that needs one: child and grandchild, and an orphan holding the pipe. */
async function fullTree(scenario: Scenario, timeoutMs?: number) {
  const ticket = await scenario.start('root', timeoutMs);
  await scenario.waitLiving(['bridge', 'child', 'grandchild', 'orphan', 'root'], 'Incomplete tree');
  scenario.signal('orphanize');
  await scenario.waitLiving(['child', 'grandchild', 'orphan', 'root'], 'Bridge still present');
  return { ticket };
}

const cases: Record<string, (scenario: Scenario) => Promise<void>> = {
  'normal-end': async (s) => {
    const ticket = await s.start('short');
    const state = await s.watch(ticket, 15000, true);
    await s.checkpoint(ticket, 'after-exit', { attempt: true, state });
  },
  'child-grandchild': async (s) => {
    const ticket = await s.start('family');
    await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
    s.signal('root-exit');
    await s.waitLiving(['child', 'grandchild'], 'Root still present');
    let state = await s.watch(ticket, 1000, false);
    await s.checkpoint(ticket, 'root-exited', { attempt: true, state });
    s.signal('stop');
    await s.waitLiving([], 'Descendants still present');
    state = await s.watch(ticket, 15000, true);
    await s.checkpoint(ticket, 'all-exited', { attempt: true, state });
  },
  orphan: async (s) => {
    const ticket = await s.start('daemon-root');
    await s.waitLiving(['daemon', 'daemon-bridge', 'daemon-root'], 'Incomplete daemon tree');
    s.signal('orphanize', 'root-exit');
    await s.waitLiving(['daemon'], 'Root or bridge still present');
    let state = await s.watch(ticket, 1500, false);
    await s.checkpoint(ticket, 'orphan-alive', { attempt: true, state });
    s.signal('stop');
    await s.waitLiving([], 'Orphan still present');
    state = await s.watch(ticket, 15000, true);
    await s.checkpoint(ticket, 'orphan-exited', { attempt: true, state });
  },
  'pipe-writer': async (s) => {
    const ticket = await s.start('writer-root');
    await s.waitLiving(['writer', 'writer-root'], 'Incomplete writer tree');
    s.signal('root-exit');
    await s.waitLiving(['writer'], 'Root still present');
    s.signal('probe-writer');
    const output = join(folderOf(ticket), 'output');
    await until(
      () => existsSync(output) && readFileSync(output, 'utf8').includes('writer alive\n'),
      'No write after the root exit',
    );
    let state = await s.watch(ticket, 1000, false);
    await s.checkpoint(ticket, 'writer-alive', { attempt: true, state });
    s.signal('stop');
    await s.waitLiving([], 'Writer still present');
    state = await s.watch(ticket, 15000, true);
    await s.checkpoint(ticket, 'writer-exited', { attempt: true, state });
  },
  abort: async (s) => {
    const { ticket } = await fullTree(s);
    // The keeper is held still while the checkpoint is read, so the request is in place and the
    // whole tree still runs: the read cannot race the keeper's own reaction.
    const { keeper } = await s.hold(ticket);
    const requested = cancel(s.tools, ticket);
    try {
      await s.checkpoint(ticket, 'requested', {
        attempt: true,
        state: requested,
        note: 'read with the keeper stopped before the cancellation request',
        held: { inTime: true, tree: ['child', 'grandchild', 'orphan', 'root'] },
      });
    } finally {
      process.kill(keeper, 'SIGCONT');
    }
    const state = await s.watch(ticket, 10000, true);
    const settled = s.living().length === 0;
    await s.checkpoint(ticket, settled ? 'settled' : 'survivor', { attempt: true, state });
  },
  timeout: async (s) => {
    const limit = 8000;
    const { ticket } = await fullTree(s, limit);
    // The keeper publishes its deadline in wall-clock time. It is held still from before that
    // deadline until the checkpoint is read after it, so the read cannot race its reaction.
    const deadline = deadlineOf(s.tools, ticket);
    if (deadline === undefined || Date.now() >= deadline - 500)
      throw new Error('No deadline window');
    const { keeper, stoppedAt } = await s.hold(ticket);
    try {
      await delay(Math.max(0, deadline + 100 - Date.now()));
      await s.checkpoint(ticket, 'deadline-passed', {
        attempt: true,
        note:
          'read 100 ms after the published deadline; the keeper was seen stopped ' +
          (deadline - stoppedAt) +
          ' ms before it',
        // 50 ms covers a difference between the wall clock and the keeper's monotonic clock.
        held: {
          inTime: stoppedAt < deadline - 50,
          tree: ['child', 'grandchild', 'orphan', 'root'],
        },
      });
    } finally {
      process.kill(keeper, 'SIGCONT');
    }
    const state = await s.watch(ticket, 10000, true);
    await s.checkpoint(ticket, 'settled', {
      attempt: true,
      state,
      ...(s.living().length > 0 ? { note: 'a job process survived the limit' } : {}),
    });
  },
  'client-restart': async (s) => {
    const command = s.command('family');
    const client = spawn(
      process.execPath,
      [
        fileURLToPath(new URL('./client.ts', import.meta.url)),
        JSON.stringify(s.tools),
        s.slot,
        s.mode,
        command.program,
        command.cwd,
        String(command.timeoutMs),
        ...command.args,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let line = '';
    client.stdout.setEncoding('utf8').on('data', (chunk: string) => (line += chunk));
    await until(() => line.includes('\n'), 'Client printed no ticket');
    const started = JSON.parse(line) as Ticket;
    await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
    const exited = new Promise((resolve) => client.once('exit', resolve));
    client.kill('SIGKILL');
    await exited;
    const ticket = recover(s.slot)!;
    if (ticket.token !== started.token) throw new Error('Recovered another job');
    s.tickets.push(ticket);
    let state = await s.watch(ticket, 1000, false);
    await s.checkpoint(ticket, 'recovered-running', { attempt: true, state });
    s.signal('root-exit', 'stop');
    await s.waitLiving([], 'Family still present');
    state = await s.watch(ticket, 15000, true);
    await s.checkpoint(ticket, 'after-end', { attempt: true, state });
  },
  'keeper-loss': async (s) => {
    const { ticket } = await fullTree(s);
    process.kill(keeperPid(ticket), 'SIGKILL');
    await until(() => inspect(s.tools, ticket).state === 'unconfirmed', 'Keeper loss not seen');
    let state = await s.watch(ticket, 1000, false);
    await s.checkpoint(ticket, 'lost-alive', { attempt: true, state });
    if (s.mode === 'coalition') {
      state = await reap(s.tools, ticket);
    } else {
      s.signal('stop');
    }
    await s.waitLiving([], 'Job processes still present');
    state = await s.watch(ticket, 2000, true);
    await s.checkpoint(ticket, 'lost-gone', {
      attempt: true,
      state,
      note:
        s.mode === 'coalition'
          ? 'reap killed the coalition members and found it empty'
          : 'the fixture ended its processes itself',
    });
  },
};

/** The replacement case, read from the attempts made at the three named checkpoints. */
function replacementRows(rows: Row[]): Row[] {
  const sources: [string, string, string, Outcome][] = [
    ['while-unconfirmed', 'keeper-loss', 'lost-alive', 'unconfirmed'],
    ['while-not-ended', 'child-grandchild', 'root-exited', 'not-ended'],
    ['after-confirmed', 'normal-end', 'after-exit', 'confirmed-end'],
  ];
  return sources.map(([checkpoint, caseId, sourceId, needed]) => {
    const { id, ...rule } = expected('replacement', checkpoint);
    const source = rows.find((row) => row.case === caseId && row.checkpoint === sourceId);
    const result = source?.observed.replacement ?? 'not attempted';
    const runs = source?.observed.replacementRuns ?? -1;
    return {
      case: 'replacement',
      checkpoint: id,
      expected: rule,
      observed: {
        state: source?.observed.state ?? 'missing',
        outcome: result,
        living: source?.observed.living ?? [],
        replacement: result,
        replacementRuns: runs,
      },
      replacementTested: source?.replacementTested ?? false,
      pass:
        source?.replacementTested === true &&
        source.observed.outcome === needed &&
        rule.allowed.includes(result) &&
        runs === (result === 'permitted' ? 1 : 0),
      note: 'attempt made at ' + caseId + '/' + sourceId,
    };
  });
}

/** A check outside the oracle; its expectation is stated from the contract text in `basis`. */
export interface ControlRow {
  readonly control: string;
  readonly basis: string;
  readonly expected: { readonly outcome: Outcome; readonly replacement: 'refused' | 'permitted' };
  readonly observed: {
    readonly state: string;
    readonly reason?: string;
    readonly outcome: Outcome;
    readonly living: readonly string[];
    readonly replacement: 'refused' | 'permitted';
    readonly replacementRuns: number;
    readonly detail?: string;
  };
  readonly pass: boolean;
}

function controlRow(
  control: string,
  basis: string,
  expected: ControlRow['expected'],
  state: State,
  replacement: { result: 'refused' | 'permitted'; runs: number },
  living: readonly string[],
  detail?: string,
  extra = true,
): ControlRow {
  const outcome = outcomeOf(state);
  return {
    control,
    basis,
    expected,
    observed: {
      state: state.state,
      ...('reason' in state ? { reason: state.reason } : {}),
      outcome,
      living,
      replacement: replacement.result,
      replacementRuns: replacement.runs,
      ...(detail ? { detail } : {}),
    },
    pass:
      extra &&
      outcome === expected.outcome &&
      replacement.result === expected.replacement &&
      replacement.runs === (expected.replacement === 'permitted' ? 1 : 0),
  };
}

const forgedBasis =
  'record 0007 decision 3 and claim 9: a record that does not prove the end leaves it unconfirmed, and an unconfirmed end blocks replacement';
const lostBasis =
  'record 0007 decision 3 and claim 9: a launch with an unknown outcome blocks replacement until it is proven unable to start or its job runs';

/** A receipt of another form appears while the tree runs: it must not count as the end. */
async function forgedReceipt(s: Scenario, variant: 'counters' | 'format'): Promise<ControlRow> {
  const ticket = await s.start('family');
  await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
  const folder = folderOf(ticket);
  const root = readFileSync(join(folder, 'root'), 'utf8').split('\n');
  // Six members still counted (any counters at all for the baseline), or a field missing.
  const fields =
    variant === 'counters'
      ? [ticket.token, root[1]!, root[2]!, '0', 'complete', '9', '3']
      : [ticket.token, root[1]!, root[2]!, '0', 'complete', '2'];
  const staged = join(folder, '.forged-receipt');
  writeFileSync(staged, fields.join('\n'), { flag: 'wx' });
  linkSync(staged, join(folder, 'receipt'));
  unlinkSync(staged);
  const state = await s.watch(ticket, 500, false);
  const replacement = await s.tryReplacement();
  return controlRow(
    'forged-receipt-' + variant,
    forgedBasis,
    { outcome: 'unconfirmed', replacement: 'refused' },
    state,
    replacement,
    s.living(),
  );
}

/** A read error and a receipt that would otherwise agree appear together: they contradict. */
async function receiptBesideReadError(s: Scenario): Promise<ControlRow> {
  const ticket = await s.start('family');
  await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
  const folder = folderOf(ticket);
  const root = readFileSync(join(folder, 'root'), 'utf8').split('\n');
  const counters = s.mode === 'coalition' ? ['2', '1'] : ['0', '0'];
  for (const [name, fields] of [
    ['read-error', [ticket.token]],
    ['receipt', [ticket.token, root[1]!, root[2]!, '0', 'complete', ...counters]],
  ] as const) {
    const staged = join(folder, '.forged-' + name);
    writeFileSync(staged, fields.join('\n'), { flag: 'wx' });
    linkSync(staged, join(folder, name));
    unlinkSync(staged);
  }
  const state = await s.watch(ticket, 500, false);
  const replacement = await s.tryReplacement();
  return controlRow(
    'receipt-beside-read-error',
    forgedBasis,
    { outcome: 'unconfirmed', replacement: 'refused' },
    state,
    replacement,
    s.living(),
  );
}

/** The keeper's own receipt, then a read-error record beside it: the end is no longer proven. */
async function readErrorAfterReceipt(s: Scenario): Promise<ControlRow> {
  const ticket = await s.start('short');
  const ended = await s.watch(ticket, 15000, true);
  const folder = folderOf(ticket);
  const staged = join(folder, '.forged-read-error');
  writeFileSync(staged, ticket.token, { flag: 'wx' });
  linkSync(staged, join(folder, 'read-error'));
  unlinkSync(staged);
  const state = inspect(s.tools, ticket);
  const replacement = await s.tryReplacement();
  return controlRow(
    'read-error-after-receipt',
    forgedBasis,
    { outcome: 'unconfirmed', replacement: 'refused' },
    state,
    replacement,
    s.living(),
    'before the read error the same job read ' + ended.state,
    ended.state === 'confirmed-end',
  );
}

/** The twin: the keeper's own receipt alone proves the end and permits one replacement. */
async function receiptAlone(s: Scenario): Promise<ControlRow> {
  const ticket = await s.start('short');
  const state = await s.watch(ticket, 15000, true);
  const replacement = await s.tryReplacement();
  return controlRow(
    'receipt-alone',
    'record 0007 decision 3 and claim 9: a confirmed end permits a replacement',
    { outcome: 'confirmed-end', replacement: 'permitted' },
    state,
    replacement,
    s.living(),
  );
}

/**
 * Self-checks of the held-checkpoint rule with invented inputs: only a hold in time with the
 * whole tree listed counts; a late hold or a missing process does not.
 */
export function heldRuleChecks() {
  const tree = ['child', 'grandchild', 'orphan', 'root'];
  const checks: [string, boolean, boolean][] = [
    ['held in time, whole tree listed', heldCounts({ inTime: true, tree }, tree), true],
    [
      'held after the deadline, whole tree listed',
      heldCounts({ inTime: false, tree }, tree),
      false,
    ],
    [
      'held in time, a process missing',
      heldCounts({ inTime: true, tree }, ['child', 'grandchild', 'root']),
      false,
    ],
  ];
  return checks.map(([name, observed, expected]) => ({
    name,
    expected,
    observed,
    pass: observed === expected,
  }));
}

/** A refusal record appears while the bound tree runs: malformed, or well formed but too late. */
async function forgedRefusal(
  s: Scenario,
  variant: 'malformed' | 'contradicting',
): Promise<ControlRow> {
  const ticket = await s.start('family');
  await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
  const folder = folderOf(ticket);
  const fields = variant === 'malformed' ? [ticket.token] : [ticket.token, '0'];
  const staged = join(folder, '.forged-refusal');
  writeFileSync(staged, fields.join('\n'), { flag: 'wx' });
  linkSync(staged, join(folder, 'refused'));
  unlinkSync(staged);
  const state = await s.watch(ticket, 500, false);
  const replacement = await s.tryReplacement();
  return controlRow(
    'refusal-' + variant,
    forgedBasis,
    { outcome: 'unconfirmed', replacement: 'refused' },
    state,
    replacement,
    s.living(),
  );
}

/** The launchd reply is treated as lost, before or after the keeper bound the request. */
async function lostReply(s: Scenario, when: LostReply): Promise<ControlRow> {
  const ticket = await start(s.tools, s.slot, s.mode, s.command('family'), when);
  s.tickets.push(ticket);
  const folder = folderOf(ticket);
  let appeared = false;
  let detail: string;
  if (when === 'before-bind') {
    // launchd still starts the keeper: it publishes its coalition, then finds the binding taken.
    await until(() => existsSync(join(folder, 'coalition')), 'The keeper never started');
    const end = Date.now() + 2000;
    while (Date.now() < end) {
      if (s.living().length > 0) appeared = true;
      await delay(100);
    }
    detail = appeared
      ? 'a workload process appeared after the seal'
      : 'the keeper started, found the binding sealed and started no workload';
  } else {
    await s.waitLiving(['child', 'family', 'grandchild'], 'Incomplete family');
    detail = 'the seal lost to the bound keeper; its workload runs';
  }
  const state = inspect(s.tools, ticket);
  const replacement = await s.tryReplacement();
  return controlRow(
    'lost-reply-' + when,
    lostBasis,
    when === 'before-bind'
      ? { outcome: 'launch-failed', replacement: 'permitted' }
      : { outcome: 'not-ended', replacement: 'refused' },
    state,
    replacement,
    s.living(),
    detail,
    !appeared,
  );
}

export async function runCases(tools: Tools, mode: Mode, base: string) {
  const rows: Row[] = [];
  const errors: string[] = [];
  const violations: string[] = [];
  const leaks: string[] = [];
  for (const [name, body] of Object.entries(cases)) {
    const scenario = new Scenario(tools, mode, base, name, rows);
    try {
      await body(scenario);
    } catch (error) {
      errors.push(name + ': ' + (error as Error).message);
    } finally {
      try {
        leaks.push(...(await scenario.cleanup()));
      } catch (error) {
        errors.push(name + ' cleanup: ' + (error as Error).message);
      }
      violations.push(...scenario.violations);
    }
  }
  rows.push(...replacementRows(rows));
  const controls: ControlRow[] = [];
  const bodies: [string, (scenario: Scenario) => Promise<ControlRow>][] = [
    ['forged-receipt-counters', (scenario) => forgedReceipt(scenario, 'counters')],
    ['forged-receipt-format', (scenario) => forgedReceipt(scenario, 'format')],
    ['refusal-malformed', (scenario) => forgedRefusal(scenario, 'malformed')],
    ['refusal-contradicting', (scenario) => forgedRefusal(scenario, 'contradicting')],
    ['receipt-beside-read-error', receiptBesideReadError],
    ['read-error-after-receipt', readErrorAfterReceipt],
    ['receipt-alone', receiptAlone],
    ...(mode === 'coalition'
      ? ([
          ['lost-reply-before-bind', (scenario) => lostReply(scenario, 'before-bind')],
          ['lost-reply-after-bind', (scenario) => lostReply(scenario, 'after-bind')],
        ] as [string, (scenario: Scenario) => Promise<ControlRow>][])
      : []),
  ];
  for (const [name, body] of bodies) {
    const scenario = new Scenario(tools, mode, base, name, []);
    try {
      controls.push(await body(scenario));
    } catch (error) {
      errors.push(name + ': ' + (error as Error).message);
    } finally {
      try {
        leaks.push(...(await scenario.cleanup()));
      } catch (error) {
        errors.push(name + ' cleanup: ' + (error as Error).message);
      }
      violations.push(...scenario.violations);
    }
  }
  // Every oracle checkpoint must be observed with its replacement rule exercised; of the two
  // outcomes of a cancellation (no process left, or a survivor) exactly one occurs.
  const exclusive = ['abort/settled', 'abort/survivor'];
  const observed = new Set(rows.map((row) => row.case + '/' + row.checkpoint));
  const missing = oracle.cases
    .flatMap((entry) => entry.checkpoints.map((checkpoint) => entry.id + '/' + checkpoint.id))
    .filter((id) => !observed.has(id) && !exclusive.includes(id));
  if (exclusive.filter((id) => observed.has(id)).length !== 1) missing.push(exclusive.join(' or '));
  const untested = rows
    .filter((row) => !row.replacementTested)
    .map((row) => row.case + '/' + row.checkpoint);
  return {
    mode,
    rows,
    coverage: { complete: missing.length === 0 && untested.length === 0, missing, untested },
    failed: rows.filter((row) => !row.pass).map((row) => row.case + '/' + row.checkpoint),
    controls,
    controlsFailed: controls.filter((row) => !row.pass).map((row) => row.control),
    heldRule: heldRuleChecks(),
    violations,
    errors,
    leaks,
  };
}
