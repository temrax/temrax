// Steering by architect sessions: what is refused, that no command can supply a condition, and that
// the work goes on when the architect, the limits or the time of a command are gone.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readLimits } from '../delivery-controller/commands.ts';
import { describe } from '../delivery-controller/controller.ts';
import { JOURNAL_FILE, targetFolder } from '../delivery-controller/journal.ts';
import { run } from '../delivery-controller/main.ts';
import type { Command, EventBody, Limits } from '../delivery-controller/model.ts';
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
  PILOT,
  PILOT_BASE,
  PILOT_TARGET,
  pilotPull,
} from '../delivery-controller/pilot.ts';
import { decide } from '../delivery-controller/policy.ts';
import { deliver, SCENARIOS, type Stage } from '../delivery-controller/scenarios.ts';
import {
  BASE,
  OLD_BASE,
  reasonsIn,
  ROWS,
  stateAfter,
  TARGET,
} from './support/delivery-conditions.ts';
import { recordedReader, REPOSITORY } from './support/delivery-github-answers.ts';

const NOW = '2026-12-28T00:00:00Z';

function limited(changed: object): Limits {
  return { version: 1, roles: { architect: { ...LIMITS.roles.architect!, ...changed } } };
}

/** Limits and a session: the two changes that stand before a command based on revision 2. */
function granted(limits: Limits | null = LIMITS, commit = BASE): EventBody[] {
  const who = { session: ARCHITECT, role: 'architect', by: 'owner' };
  return [
    { type: 'limits', commit, limits },
    { type: 'session_authorised', ...who },
  ];
}

function sent(order: Order, changed: object = {}, basedOn = 2): EventBody {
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
const publishing = { effect: 'publish_records', attempt: '10-1' } as const;
const OPEN: EventBody = { type: 'intent', ...publishing, base: BASE };
const DONE: EventBody = { type: 'result', ...publishing, outcome: 'present' };

/** A reason, the command that earns it, what it changes, and the grant and events before it. */
type Try = readonly [Order, object?, EventBody[]?, ...EventBody[]];
const REFUSALS: readonly (readonly [string, Try, Try])[] = [
  ['limits_missing', [FIRST, {}, granted(null)], [FIRST]],
  ['limits_missing', [FIRST, {}, granted(LIMITS, OLD_BASE)], [FIRST]],
  ['session_not_authorised', [FIRST, { session: 'other' }], [FIRST]],
  ['command_not_granted', [FIRST, {}, granted(limited({ commands: ['hold'] }))], [FIRST]],
  ['outside_limits', [FIRST, { pullRequests: [10, 11, 12, 13] }], [FIRST]],
  ['outside_limits', [PLACES, { value: 6 }], [PLACES]],
  ['outside_limits', [REASSIGN, { to: 'worker-8' }], [REASSIGN]],
  ['command_expired', [FIRST, { expiresAt: NOW }], [FIRST]],
  ['lasts_too_long', [FIRST, {}, granted(limited({ hours: 1 }))], [FIRST]],
  // The second of two sessions on one revision has not seen what the first one ordered.
  ['command_stale', [PLACES, { id: 'b' }, granted(), sent(FIRST)], [PLACES]],
  ['attempt_unknown', [REASSIGN, { pullRequest: 77 }], [REASSIGN]],
  ['attempt_not_steerable', [REASSIGN, {}, granted(), OPEN], [REASSIGN, {}, granted(), OPEN, DONE]],
  ['owner_changed', [REASSIGN, { from: 'worker-2' }], [REASSIGN]],
  ['command_unknown', [WITHDRAW], [WITHDRAW, { id: 'b', basedOn: 3 }, granted(), sent(FIRST)]],
];

for (const [reason, bad, good] of REFUSALS)
  test(`a command is refused: ${reason}`, () => {
    const answerTo = ([order, changed, grant = granted(), ...before]: Try) =>
      stateAfter({}, [...grant, ...before, sent(order, changed)]).targets[0]!.steering.judged.at(
        -1,
      );
    assert.equal(answerTo(bad)?.refused, reason);
    assert.equal(answerTo(good)?.refused, null);
  });

test('no accepted command, alone or with all others, supplies a missing condition', () => {
  // Each as favourable to the pull request as it can be; the hold is withdrawn when all come.
  const hold: Order = { kind: 'hold', pullRequest: 10 };
  const kinds: Order[] = [FIRST, { kind: 'gate', through: [10] }, PLACES, REASSIGN, hold];
  const all = [...kinds, { ...WITHDRAW, command: 'command-6' }];
  for (const [reasons, change, later = []] of ROWS)
    for (const orders of [...kinds.map((order) => [order]), all]) {
      const commands = orders.map((order, index) => sent(order, {}, 2 + index));
      const state = stateAfter(change, [...granted(), ...later, ...commands]);
      const { judged } = state.targets[0]!.steering;
      assert.equal(judged.filter(({ refused }) => refused === null).length, orders.length);
      const decisions = decide(state);
      assert.ok(!decisions.some(({ kind }) => kind === 'submit'), reasons);
      const held: string =
        orders.length === 1 && orders[0] === hold ? 'held_by_command architect' : '';
      const left: string[] = reasonsIn(decisions)
        .split(', ')
        .filter((reason) => reason !== held);
      assert.equal(left.join(', '), reasons);
    }
});

const decisionsOf = (on: Stage) => decide(on.journal.state).map(describe);
const passTime = (on: Stage) => void (on.world.now = END);
const revoke = ({ journal, target }: Stage) => {
  const who = { session: ARCHITECT, by: 'owner' };
  journal.record({ type: 'session_revoked', id: 'gone', target, ...who });
};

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

for (const [name, end] of [
  ['at its end time', passTime],
  ['at once when the session is revoked', revoke],
  [
    'at once when the limits no longer grant it',
    (on) => void (on.world.limits = limited({ commands: [] })),
  ],
] satisfies [string, (on: Stage) => void][])
  test(`a hold ends ${name}, and the package is submitted`, () => {
    const on = steered(pullsOf(725));
    give(on, { kind: 'hold', pullRequest: 725 });
    deliver(on);
    const held = `wait #725 [handed_over]: held_by_command until ${END} (architect)`;
    assert.deepEqual(decisionsOf(on), [held]);
    end(on);
    deliver(on);
    assert.deepEqual(decisionsOf(on), ['counted #725 at 725b0001']);
  });

test('the command line stores, refuses, asks and shows', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-delivery-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, 'form.json');
  const state = ['--state', join(folder, 'state')];
  const who = [...state, '--target', '1:refs/heads/main', '--session', ARCHITECT, '--by', 'owner'];
  const pull = pilotPull(713);
  const pulls = new Map([[713, { head: pull.head, landed: null }]]);
  const limits = JSON.stringify(LIMITS);
  const reader = recordedReader({ tip: PILOT_BASE, pulls, gateJobs: '{}', limits });
  const call = (...args: string[]): string => {
    const lines: string[] = [];
    const code = run(
      args,
      (line) => lines.push(line),
      () => reader,
      NOW,
    );
    return `${code} ${lines.join('\n')}`;
  };
  const send = (name: string, form: object): string => {
    writeFileSync(file, JSON.stringify(form));
    return call(name, ...state, '--file', file);
  };
  const stored = () =>
    readFileSync(join(targetFolder(state[1]!, PILOT_TARGET), JOURNAL_FILE), 'utf8');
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

  assert.equal(send('command', hold), '0 command one accepted, revision 3');
  assert.match(send('command', { ...hold, pullRequest: 1 }), /^2 refused \(command_reused\)/u);
  assert.match(
    send('command', { ...hold, id: 'two' }),
    /^2 command two refused \(command_stale\)/u,
  );
  assert.match(call('status', ...state), /revision 3\n.*\ncommand one: hold by architect-1 until/u);
  call('revoke', ...who);
  assert.match(call('status', ...state), /revision 4\ncommand one: .*effect \(session_not_auth/u);
});

test('limits that leave no place in preparation are no limits', () => {
  const none = JSON.stringify(limited({ preparation: { min: 0, max: 3 } }));
  assert.throws(() => readLimits(none), { code: 'limits_invalid' });
});
