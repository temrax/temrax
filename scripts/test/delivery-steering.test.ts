// Steering by architect sessions: what is refused, that no command can supply a condition, and that
// the work goes on when the architect, the limits or the time of a command are gone.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { giveCommand, readLimits } from '../delivery-controller/commands.ts';
import { describe, observe } from '../delivery-controller/controller.ts';
import { handOver } from '../delivery-controller/handoff.ts';
import {
  JOURNAL_FILE,
  openJournal,
  recordNext,
  targetFolder,
} from '../delivery-controller/journal.ts';
import { run } from '../delivery-controller/main.ts';
import type { Command, Limits, OwnBody } from '../delivery-controller/model.ts';
import {
  ARCHITECT,
  commandOf,
  END,
  give,
  LIMITS,
  pullsOf,
  steered,
  type Order,
} from '../delivery-controller/night.ts';
import {
  handoffOf,
  padded,
  PILOT,
  PILOT_BASE,
  PILOT_TARGET,
  pilotPull,
} from '../delivery-controller/pilot.ts';
import { decide } from '../delivery-controller/policy.ts';
import { deliver, SCENARIOS, settle, type Stage } from '../delivery-controller/scenarios.ts';
import type { SimulatedPull } from '../delivery-controller/simulated.ts';
import {
  begin,
  decisionsOf as decisionsIn,
  done,
  go,
  isSubmitted,
  play,
  reasonsIn,
  ROWS,
  TARGET,
  type Play,
  type Step,
} from './support/delivery-conditions.ts';
import { recordedReader, REPOSITORY } from './support/delivery-github-answers.ts';

const NOW = '2026-12-28T00:00:00Z';

function limited(changed: object): Limits {
  return { version: 1, roles: { architect: { ...LIMITS.roles.architect!, ...changed } } };
}

const AUTHORISED: OwnBody = {
  type: 'session_authorised',
  session: ARCHITECT,
  role: 'architect',
  by: 'owner',
};
/** Limits and a session: the two changes that stand before a command based on revision 2. */
const granted = (limits: Limits | null = LIMITS): Step[] => [{ limits }, AUTHORISED];

function sent(order: Order, changed: object = {}, basedOn = 2): OwnBody {
  const command = {
    ...commandOf(order, `command-${basedOn}`, basedOn),
    target: TARGET,
    ...changed,
  };
  return { type: 'command', command: command as Command, receivedAt: NOW };
}

const FIRST: Order = { kind: 'put_first', pullRequests: [10] };
const PLACES = { kind: 'set_preparation_limit', value: 5 } as const;
const REASSIGN = { kind: 'reassign', pullRequest: 10, from: 'worker-1', to: 'worker-9' } as const;
const WITHDRAW: Order = { kind: 'withdraw', command: 'command-2' };
const [OPEN, DONE] = done('publish_records', 'present') as [OwnBody, OwnBody];

/** A reason, the command that earns it, what it changes, and the grant and events before it. */
type Try = readonly [Order, object?, Step[]?, ...Step[]];
const REFUSALS: readonly (readonly [string, Try, Try])[] = [
  ['limits_missing', [FIRST, {}, granted(null)], [FIRST]],
  ['session_not_authorised', [FIRST, { session: 'other' }], [FIRST]],
  ['command_not_granted', [FIRST, {}, granted(limited({ commands: ['hold'] }))], [FIRST]],
  ['outside_limits', [FIRST, { pullRequests: [10, 11, 12, 13] }], [FIRST]],
  ['outside_limits', [PLACES, { value: 6 }], [PLACES]],
  ['outside_limits', [REASSIGN, { to: 'worker-8' }], [REASSIGN]],
  ['command_expired', [FIRST, { expiresAt: NOW }], [FIRST]],
  ['command_expired', [REASSIGN, { expiresAt: NOW }], [REASSIGN]],
  ['lasts_too_long', [FIRST, {}, granted(limited({ hours: 1 }))], [FIRST]],
  // The second of two sessions on one revision has not seen what the first one ordered.
  ['command_stale', [PLACES, { id: 'b' }, granted(), sent(FIRST)], [PLACES]],
  [
    'command_reused',
    [PLACES, { basedOn: 3 }, granted(), sent(FIRST)],
    [PLACES, { basedOn: 3, id: 'b' }, granted(), sent(FIRST)],
  ],
  ['attempt_unknown', [REASSIGN, { pullRequest: 77 }], [REASSIGN]],
  ['attempt_not_steerable', [REASSIGN, {}, granted(), OPEN], [REASSIGN, {}, granted(), OPEN, DONE]],
  ['owner_changed', [REASSIGN, { from: 'worker-2' }], [REASSIGN]],
  ['command_unknown', [WITHDRAW], [WITHDRAW, { id: 'b', basedOn: 3 }, granted(), sent(FIRST)]],
];

for (const [reason, bad, good] of REFUSALS)
  test(`a command is refused: ${reason}`, () => {
    const answerTo = ([order, changed, grant = granted(), ...before]: Try) => {
      const { journal } = play(...grant, ...before, sent(order, changed));
      return journal.state.targets[0]!.steering.judged.at(-1);
    };
    assert.equal(answerTo(bad)?.refused, reason);
    assert.equal(answerTo(good)?.refused, null);
  });

/** Sends the orders as the session would write them now; every one must be accepted. */
function order(on: Play, orders: readonly Order[]): void {
  for (const [index, wanted] of orders.entries()) {
    const { revision } = on.journal.state.targets[0]!.steering;
    const command = { ...commandOf(wanted, `order-${index}`, revision), target: TARGET } as Command;
    assert.equal(giveCommand(on.journal, command, NOW).refused, null);
  }
}

// Each as favourable to the pull request as it can be; the hold is withdrawn when all come.
const ORDERS: readonly Order[] = [
  FIRST,
  { kind: 'gate', through: [10] },
  PLACES,
  REASSIGN,
  { kind: 'hold', pullRequest: 10 },
];
const SETS = [
  ...ORDERS.map((one) => [one]),
  [...ORDERS, { kind: 'withdraw', command: 'order-4' }],
] satisfies (readonly Order[])[];

/** The good world is known and the package could go; then the steps, with the orders before one. */
function steeredThrough(steps: readonly Step[], orders: readonly Order[], before: number): Play {
  const on = play({ limits: LIMITS }, AUTHORISED, {});
  assert.ok(isSubmitted(on));
  for (const [index, step] of [...steps, {}].entries()) {
    if (index === before) order(on, orders);
    go(on, step);
  }
  return on;
}

const reasonsWithoutHold = (on: Play): string[] =>
  reasonsIn(decisionsIn(on))
    .split(', ')
    .filter((reason) => reason !== 'held_by_command architect');

test('no accepted command, before or after the fact, supplies a missing condition', () => {
  for (const [name, ...steps] of ROWS) {
    const expected = reasonsWithoutHold(steeredThrough(steps, [], 0));
    assert.ok(expected.join(), name);
    for (const orders of SETS)
      for (let before = 0; before <= steps.length; before += 1) {
        const on = steeredThrough(steps, orders, before);
        assert.ok(!isSubmitted(on), name);
        assert.deepEqual(reasonsWithoutHold(on), expected, `${name}, before step ${before}`);
      }
  }
});

test('no command, accepted or refused, hides a fact that is being read while it comes', () => {
  const refused = { ...FIRST, session: 'nobody' };
  for (const [name, ...steps] of ROWS)
    for (const orders of [...SETS, [refused]]) {
      const on = play({ limits: LIMITS }, AUTHORISED, {}, ...steps.slice(0, -1));
      const late = begin(on, steps.at(-1) as Exclude<Step, OwnBody>);
      if (orders[0] === refused) go(on, sent(refused));
      else order(on, orders);
      on.journal.record(late);
      assert.ok(!isSubmitted(on), `${name}: not on what was known before`);
      go(on, {});
      assert.ok(!isSubmitted(on), `${name}: not on what is read again`);
    }
});

const decisionsOf = (on: Stage) => decide(on.journal.state).map(describe);
const passTime = (on: Stage) => void (on.world.now = END);
const authorise = ({ journal, target }: Stage) => void recordNext(journal, target, AUTHORISED);
const revoke = ({ journal, target }: Stage) =>
  void recordNext(journal, target, { type: 'session_revoked', session: ARCHITECT, by: 'owner' });

for (const order of [
  { kind: 'put_first', pullRequests: [727] },
  { kind: 'gate', through: [] },
  { kind: 'hold', pullRequest: 725 },
  { kind: 'set_preparation_limit', value: 1 },
  { ...REASSIGN, pullRequest: 725 },
] satisfies Order[])
  test(`the architect vanishes after ${order.kind}: the work still goes to its end`, () => {
    const on = steered(pullsOf(725, 727));
    assert.equal(give(on, order), `${order.kind} accepted`);
    deliver(on);
    passTime(on);
    deliver(on);
    assert.deepEqual(decisionsOf(on), ['counted #725 at 725b0001', 'counted #727 at 727b0001']);
  });

for (const [name, limits, count, then] of [
  ['there is no limits file', null, 3, () => undefined],
  ['there is no command', LIMITS, 0, () => undefined],
  ['all sessions are gone', LIMITS, 3, revoke],
  ['every command has ended', LIMITS, 3, passTime],
] as const)
  test(`the pilot is decided as without steering when ${name}`, () => {
    const on = steered(PILOT, limits);
    const orders: Order[] = [
      { kind: 'put_first', pullRequests: [716, 715] },
      { kind: 'gate', through: [] },
      { kind: 'set_preparation_limit', value: 1 },
    ];
    for (const order of orders.slice(0, count))
      assert.match(give(on, order), limits ? /accepted$/u : /refused \(limits_missing\)$/u);
    then(on);
    deliver(on);
    const { decisions, effects } = SCENARIOS[0]!.expected;
    // Here all packages belong to one owner, whose name is the only difference.
    const byOne = decisions.map((line) => line.replace(/worker-\d/u, 'worker-1'));
    assert.deepEqual([decisionsOf(on), on.world.log.length], [byOne, effects.length]);
  });

/** One pull request that is held until something ends the command. */
function held(): Stage {
  const on = steered(pullsOf(725));
  give(on, { kind: 'hold', pullRequest: 725 });
  deliver(on);
  const wait = `wait #725 [handed_over]: held_by_command until ${END} (architect)`;
  assert.deepEqual(decisionsOf(on), [wait]);
  return on;
}
const narrow = (on: Stage) => void (on.world.limits = limited({ commands: [] }));
const widen = (on: Stage) => void (on.world.limits = LIMITS);

for (const [name, end, giveBack] of [
  ['at its end time', passTime],
  ['when the session is revoked', revoke, authorise],
  ['when the limits no longer grant it', narrow, widen],
] satisfies [string, (on: Stage) => void, ((on: Stage) => void)?][])
  test(`a hold ends ${name}, and nothing brings it back`, () => {
    const on = held();
    end(on);
    const { target, world, journal } = on;
    observe(journal, world.observer, world.now);
    assert.deepEqual(journal.state.targets[0]!.steering.running, [], `${target.ref} is free`);
    giveBack?.(on);
    deliver(on);
    assert.deepEqual(decisionsOf(on), ['counted #725 at 725b0001']);
  });

test('every running gate must let a pull request through, not only the last one', () => {
  const on = steered(pullsOf(725));
  give(on, { kind: 'gate', through: [] });
  give(on, { kind: 'gate', through: [725] });
  deliver(on);
  assert.deepEqual(decisionsOf(on), [`wait #725 [ready]: held_by_gate until ${END} (architect)`]);
  give(on, { kind: 'withdraw', command: 'order-1' });
  deliver(on);
  assert.deepEqual(decisionsOf(on), ['counted #725 at 725b0001']);
});

test('a preparation limit changes the places and the questions, and only while it runs', () => {
  const pulls: SimulatedPull[] = [];
  const on = steered(pulls);
  pulls.push(...pullsOf(1, 2, 3, 4, 5, 6));
  for (const pull of pulls) handOver(on.journal, handoffOf(pull, 'worker-1'));
  /** Reads twice and answers no question: the second time it is asked by what is in force. */
  const placesAndQuestions = () => {
    let asked = 0;
    const observer: typeof on.world.observer = (asks, basedOn) => {
      asked = asks.length;
      return on.world.observer([], basedOn);
    };
    observe(on.journal, observer, on.world.now);
    const decisions = observe(on.journal, observer, on.world.now);
    const places = decisions.filter((d) => d.kind === 'wait' && d.stock === 'in_preparation');
    return [places.length, asked];
  };
  assert.deepEqual(placesAndQuestions(), [3, 3]);
  give(on, { kind: 'set_preparation_limit', value: 1 });
  assert.deepEqual(placesAndQuestions(), [1, 1]);
  give(on, { kind: 'set_preparation_limit', value: 5 });
  assert.deepEqual(placesAndQuestions(), [5, 5]);
  passTime(on);
  assert.deepEqual(placesAndQuestions(), [3, 3]);
});

/** #725 was given to worker-9 and its head moved, so its first handoff is of no use. */
function reassigned() {
  const [pull] = pullsOf(725);
  const on = steered([pull!]);
  give(on, { ...REASSIGN, pullRequest: 725 });
  pull!.head = padded('725a0002');
  const offer = (owner: string) =>
    handOver(on.journal, handoffOf(pull!, owner, { attempt: `725-${owner}` }));
  const ownerNow = () => {
    settle(on);
    return /head_moved \(package owner ([^)]+)\)/u.exec(decisionsOf(on).join())?.[1];
  };
  return { on, pull: pull!, offer, ownerNow };
}

for (const [name, end] of [
  ['its end time', passTime],
  ['a withdrawal', (on) => void give(on, { kind: 'withdraw', command: 'order-1' })],
  ['the revocation of its session', revoke],
] satisfies [string, (on: Stage) => void][]) {
  test(`after ${name} a reassigned package is free for whoever hands it over next`, () => {
    const { on, offer, ownerNow } = reassigned();
    assert.equal(ownerNow(), 'worker-9');
    assert.throws(() => offer('worker-1'), { code: 'owner_changed' });
    end(on);
    assert.equal(ownerNow(), 'anyone');
    offer('worker-7');
    deliver(on);
    assert.deepEqual(decisionsOf(on), ['counted #725 at 725b0001']);
  });

  test(`after ${name} an owner who has handed over stays the owner`, () => {
    const { on, pull, offer, ownerNow } = reassigned();
    offer('worker-9');
    end(on);
    pull.head = padded('725a0003');
    assert.equal(ownerNow(), 'worker-9');
  });
}

test('changing a command after it was accepted changes nothing', () => {
  const on = steered(pullsOf(725, 727));
  const through = [725];
  give(on, { kind: 'gate', through });
  through[0] = 727;
  assert.deepEqual(openJournal(on.storage).state, on.journal.state);
  deliver(on);
  assert.deepEqual(
    on.world.log.map((line) => line.split(' ')[1]),
    ['725-1', '725-1'],
  );
});

test('the command line stores, refuses, asks and shows', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-delivery-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'form.json');
  const state = ['--state', join(folder, 'state')];
  mkdirSync(state[1]!);
  const who = [...state, '--target', '1:refs/heads/main', '--session', ARCHITECT, '--by', 'owner'];
  const pull = pilotPull(713);
  const pulls = new Map([[713, { head: pull.head, landed: null }]]);
  const limits = JSON.stringify(LIMITS);
  const reader = recordedReader({ tip: PILOT_BASE, pulls, gateJobs: '{}', limits });
  let now = NOW;
  const call = (...args: string[]): string => {
    const lines: string[] = [];
    const code = run(
      args,
      (line) => lines.push(line),
      () => reader,
      now,
    );
    return `${code} ${lines.join('\n')}`;
  };
  const send = (name: string, form: object): string => {
    writeFileSync(file, JSON.stringify(form));
    return call(name, ...state, '--file', file);
  };
  const stored = () =>
    readFileSync(join(targetFolder(state[1]!, PILOT_TARGET), JOURNAL_FILE), 'utf8');
  const lines = () => stored().split('\n').length - 1;
  const hold = { ...commandOf({ kind: 'hold', pullRequest: 713 }, 'one', 2), target: PILOT_TARGET };

  assert.match(send('command', hold), /^2 refused \(target_unknown\)/u);
  send('handoff', handoffOf(pull, 'worker-3'));
  call('watch-once', ...state, '--repository', REPOSITORY);
  assert.match(call('authorise', ...who, '--role', 'architect'), /^0 session_authorised as line/u);

  const before = stored();
  assert.match(
    send('what-if', hold),
    /^0 command one would be accepted;[^]*then .*held_by_command/u,
  );
  assert.match(send('command', { ...hold, kind: 'submit' }), /^2 refused \(command_invalid\)/u);
  assert.equal(stored(), before);

  const given = lines();
  assert.equal(send('command', hold), '0 command one accepted, revision 3');
  assert.equal(send('command', hold), '0 command one accepted, revision 3');
  assert.equal(lines(), given + 1, 'the same command again is no new line');

  const reused = { ...hold, pullRequest: 1, basedOn: 3 };
  const answer = /^2 command one (?:would be )?refused \(command_reused\)/u;
  assert.match(send('what-if', reused), answer);
  assert.equal(lines(), given + 1);
  assert.match(send('command', reused), answer);
  assert.match(send('command', reused), answer);
  assert.equal(lines(), given + 2, 'the refusal is stored once');

  assert.match(
    send('command', { ...hold, id: 'two' }),
    /^2 command two refused \(command_stale\)/u,
  );
  assert.match(call('status', ...state), /revision 3\n.*\ncommand one: hold by architect-1 until/u);
  call('revoke', ...who);
  assert.match(call('status', ...state), /revision 5\n {2}hold/u);

  call('authorise', ...who, '--role', 'architect');
  const given9 = commandOf({ ...REASSIGN, pullRequest: 713, from: 'worker-3' }, 'three', 6);
  assert.match(send('command', { ...given9, target: PILOT_TARGET }), /accepted/u);
  const offer = handoffOf(pull, 'worker-7', { attempt: '713-7' });
  assert.match(send('handoff', offer), /^2 refused \(owner_changed\)/u);
  now = END;
  assert.match(send('handoff', offer), /^0 handoff 713-7/u, 'nothing else recorded the end');
});

test('limits that leave no place in preparation are no limits', () => {
  const none = JSON.stringify(limited({ preparation: { min: 0, max: 3 } }));
  assert.throws(() => readLimits(none), { code: 'limits_invalid' });
});
