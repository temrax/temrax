// Six interventions of an architect in a real night, each next to the same night without the one
// thing that mattered. Pull request numbers are recorded; commits, owners and times are invented.
import { giveCommand } from './commands.ts';
import { describe } from './controller.ts';
import { handOver } from './handoff.ts';
import { ControllerRefusal, type Command, type Limits } from './model.ts';
import { handoffOf, padded, PILOT_BASE } from './pilot.ts';
import { decide } from './policy.ts';
import { deliver, settle, stage, type Outcome, type Scenario, type Stage } from './scenarios.ts';
import type { SimulatedPull } from './simulated.ts';

export const ARCHITECT = 'architect-1';
export const LIMITS: Limits = {
  version: 1,
  roles: {
    architect: {
      commands: ['put_first', 'gate', 'hold', 'set_preparation_limit', 'reassign', 'withdraw'],
      first: { max: 3 },
      preparation: { min: 1, max: 5 },
      owners: ['worker-9'],
      hours: 8,
    },
  },
};
/** The end time of every command of the night, two hours after its beginning. */
export const END = '2026-12-28T02:00:00Z';

type Bare<C> = C extends Command
  ? Omit<C, 'version' | 'target' | 'id' | 'session' | 'basedOn' | 'reason' | 'expiresAt'>
  : never;
/** What a command wants, without who sends it and until when. */
export type Order = Bare<Command>;

export function commandOf(order: Order, id: string, basedOn: number, session = ARCHITECT) {
  const lasts = order.kind === 'reassign' || order.kind === 'withdraw' ? {} : { expiresAt: END };
  return { version: 1, id, session, basedOn, reason: 'night', ...lasts, ...order };
}

/** Sends a command as the session would write it now, on the revision it sees. */
export function give({ journal, target, world }: Stage, order: Order, session?: string): string {
  const { revision, judged } = journal.state.targets[0]!.steering;
  const command = commandOf(order, `order-${judged.length + 1}`, revision, session);
  const { refused } = giveCommand(journal, { ...command, target } as Command, world.now);
  return `${order.kind} ${refused ? `refused (${refused})` : 'accepted'}`;
}

/** Handoffs with a known architect, prepared while the audit of the base still runs. */
export function steered(pulls: readonly SimulatedPull[], limits: Limits | null = LIMITS): Stage {
  const on = stage(
    pulls,
    pulls.map((pull) => handoffOf(pull, 'worker-1')),
  );
  on.world.limits = limits;
  on.world.setAudit(PILOT_BASE, 'pending');
  const who = { session: ARCHITECT, role: 'architect', by: 'owner', target: on.target };
  on.journal.record({ type: 'session_authorised', id: 'session-1', ...who });
  settle(on);
  return on;
}

export function pullsOf(...numbers: number[]): SimulatedPull[] {
  return numbers.map((pullRequest) => ({
    pullRequest,
    head: padded(`${pullRequest}a0001`),
    group: padded(`${pullRequest}b0001`),
  }));
}

/** Runs to the end and answers the queue entries in their order. */
function finish(on: Stage, decisions: readonly string[]): Outcome {
  deliver(on);
  const entries = on.world.log.filter((line) => line.startsWith('enqueue'));
  return { decisions, effects: entries.map((line) => line.split(' ')[1]!) };
}

/** 728 is handed over only after the command that names it. */
function releaseFirst(isGiven: boolean): Outcome {
  const pulls = pullsOf(719, 725, 727);
  const on = steered(pulls);
  const said = isGiven ? [give(on, { kind: 'put_first', pullRequests: [727, 728, 725] })] : [];
  const [late] = pullsOf(728);
  pulls.push(late!);
  handOver(on.journal, handoffOf(late!, 'worker-2'));
  return finish(on, said);
}

function gated(isWithdrawn: boolean): Outcome {
  const on = steered(pullsOf(726, 727));
  const said = [give(on, { kind: 'gate', through: [726] })];
  deliver(on);
  const held = decide(on.journal.state).find(({ kind }) => kind === 'wait');
  if (held) said.push(describe(held));
  if (isWithdrawn) said.push(give(on, { kind: 'withdraw', command: 'order-1' }));
  else on.world.now = END;
  return finish(on, said);
}

function swapped(isAuthorised: boolean): Outcome {
  const on = steered(pullsOf(723, 720));
  const session = isAuthorised ? ARCHITECT : 'architect-2';
  return finish(on, [give(on, { kind: 'put_first', pullRequests: [720, 723] }, session)]);
}

/** 727 is dropped with a group that was not at fault, and comes again while a gate is closed. */
function droppedAndBack(isPutFirst: boolean): Outcome {
  const [pull, other] = pullsOf(727, 725);
  pull!.dropped = 'merge group red (runner lost)';
  const on = steered([pull!, other!]);
  const said = isPutFirst ? [give(on, { kind: 'put_first', pullRequests: [727] })] : [];
  on.world.setAudit(PILOT_BASE, 'green');
  settle(on);
  said.push(give(on, { kind: 'gate', through: [] }));
  deliver(on);
  delete pull!.dropped;
  handOver(on.journal, handoffOf(pull!, 'worker-1', { attempt: '727-2' }));
  settle(on);
  const command = `order-${said.length}`;
  return finish(on, [...said, give(on, { kind: 'withdraw', command })]);
}

/** The owner of 726 has gone quiet; a new head comes from them after all, and from the new owner. */
function newOwner(isReassigned: boolean): Outcome {
  const [pull] = pullsOf(726);
  const on = steered([pull!]);
  const to = { from: 'worker-1', to: 'worker-9' };
  const said = isReassigned ? [give(on, { kind: 'reassign', pullRequest: 726, ...to })] : [];
  pull!.head = padded('726a0002');
  try {
    handOver(on.journal, handoffOf(pull!, 'worker-1', { attempt: '726-late' }));
  } catch (error) {
    if (!(error instanceof ControllerRefusal)) throw error;
    said.push(`late handoff refused (${error.code})`);
    handOver(on.journal, handoffOf(pull!, 'worker-9', { attempt: '726-new' }));
  }
  return finish(on, said);
}

const HELD = `wait #727 [ready]: held_by_gate until ${END} (architect)`;

/** Title, title of the twin, the night, and what each of the two must give. */
const NIGHTS: readonly [string, string, (isSteered: boolean) => Outcome, Outcome, Outcome][] = [
  [
    'a release goes first, one part of it is still to come',
    'no command: the order of the handoffs',
    releaseFirst,
    { decisions: ['put_first accepted'], effects: ['727-1', '728-1', '725-1', '719-1'] },
    { decisions: [], effects: ['719-1', '725-1', '727-1', '728-1'] },
  ],
  [
    'nobody behind #726 until a word, which a withdrawal gives',
    'the word never comes: the gate opens at its end time',
    gated,
    { decisions: ['gate accepted', HELD, 'withdraw accepted'], effects: ['726-1', '727-1'] },
    { decisions: ['gate accepted', HELD], effects: ['726-1', '727-1'] },
  ],
  [
    'two are swapped',
    'the same command from a session that nobody authorised',
    swapped,
    { decisions: ['put_first accepted'], effects: ['720-1', '723-1'] },
    {
      decisions: ['put_first refused (session_not_authorised)'],
      effects: ['723-1', '720-1'],
    },
  ],
  [
    'dropped without a fault of its own, #727 keeps its place',
    'without a place it queues up again',
    droppedAndBack,
    {
      decisions: ['put_first accepted', 'gate accepted', 'withdraw accepted'],
      effects: ['727-1', '727-2', '725-1'],
    },
    { decisions: ['gate accepted', 'withdraw accepted'], effects: ['727-1', '725-1', '727-2'] },
  ],
  [
    'a quiet owner is replaced and their late handoff refused',
    'not replaced, the same late handoff counts',
    newOwner,
    {
      decisions: ['reassign accepted', 'late handoff refused (owner_changed)'],
      effects: ['726-new'],
    },
    { decisions: [], effects: ['726-late'] },
  ],
];

export const NIGHT: readonly Scenario[] = NIGHTS.flatMap(
  ([title, twin, night, expected, without], index) => [
    { name: `steering ${index + 1}`, title, run: () => night(true), expected },
    {
      name: `steering ${index + 1}, twin`,
      title: twin,
      run: () => night(false),
      expected: without,
    },
  ],
);
