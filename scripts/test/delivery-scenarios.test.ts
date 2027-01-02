// The replay of the pilot and of the cases next to it, a crash at every point of a run, and the
// proof from the source that the controller holds no way to write to GitHub or Git.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { giveCommand } from '../delivery-controller/commands.ts';
import { describe, observe, runUntilIdle, step } from '../delivery-controller/controller.ts';
import type { Effects } from '../delivery-controller/effects.ts';
import { targetKey, type Command } from '../delivery-controller/model.ts';
import { handOver } from '../delivery-controller/handoff.ts';
import { openJournal, recordNext, type Storage } from '../delivery-controller/journal.ts';
import { run } from '../delivery-controller/main.ts';
import {
  ARCHITECT,
  commandOf,
  END,
  LIMITS,
  NIGHT,
  type Order,
} from '../delivery-controller/night.ts';
import {
  handoffOf,
  padded,
  PILOT_BASE,
  PILOT_TARGET,
  pilotPull,
} from '../delivery-controller/pilot.ts';
import { decide } from '../delivery-controller/policy.ts';
import { deliver, SCENARIOS, settle, stage, type Stage } from '../delivery-controller/scenarios.ts';
import { memoryStorage, simulate, SimulatedCrash } from '../delivery-controller/simulated.ts';

for (const { name, title, run: play, expected } of [...SCENARIOS, ...NIGHT])
  test(`scenario ${name}: ${title}`, () => assert.deepEqual(play(), expected));

test('replay prints every scenario and ends with 0', () => {
  const lines: string[] = [];
  assert.equal(
    run(['replay'], (line) => lines.push(line)),
    0,
  );
  assert.equal(lines.at(-1), '38 of 38 expectations met; simulation: nothing was submitted');
});

/** `write 7`: right after the seventh durable write; `effect 3 before`: around the third effect. */
type Cut = `write ${number}` | `effect ${number} ${'before' | 'after'}`;

/**
 * Three deliverable packages and one whose review asks for changes; an architect who puts 713 first
 * and holds 711 until the end time; one crash at the cut.
 */
function runWithCrash(cut: Cut | null) {
  const refused = { ...pilotPull(715), head: padded('f643796c'), review: 'red' as const };
  const pulls = [pilotPull(711), refused, pilotPull(714), pilotPull(713)];
  const world = simulate(PILOT_TARGET, PILOT_BASE, pulls);
  world.limits = LIMITS;
  const start = world.now;
  const target = PILOT_TARGET;
  const who = { target, session: ARCHITECT, role: 'architect', by: 'owner' };
  const orders: Order[] = [
    { kind: 'put_first', pullRequests: [713] },
    { kind: 'hold', pullRequest: 711 },
  ];
  const stored = memoryStorage();
  let writes = 0;
  let calls = 0;
  let crashes = 0;
  const crashAt = (point: Cut): void => {
    if (point !== cut) return;
    crashes += 1;
    throw new SimulatedCrash();
  };
  const storage: Storage = {
    ...stored,
    append(text) {
      stored.append(text);
      writes += 1;
      crashAt(`write ${writes}`);
    },
  };
  const cutting =
    <Given extends unknown[]>(effect: (...given: Given) => void) =>
    (...given: Given): void => {
      calls += 1;
      const call = calls;
      crashAt(`effect ${call} before`);
      effect(...given);
      crashAt(`effect ${call} after`);
    };
  const effects: Effects = {
    ...world.effects,
    publishRecords: cutting(world.effects.publishRecords),
    enqueue: cutting(world.effects.enqueue),
  };
  for (;;) {
    try {
      const journal = openJournal(storage);
      for (const pull of pulls) handOver(journal, handoffOf(pull, pull.owner));
      journal.record({ type: 'session_authorised', id: 'session-1', ...who });
      observe(journal, world.observer, world.now);
      // Limits and session stand before the first command, so it is based on revision 2.
      for (const [index, order] of orders.entries()) {
        const command = { ...commandOf(order, `order-${index}`, 2 + index), target } as Command;
        giveCommand(journal, command, start);
      }
      for (;;) {
        runUntilIdle(journal, target, world.observer, effects, world.now);
        if (world.advance()) continue;
        if (world.now === END) break;
        world.now = END;
      }
      assert.deepEqual(openJournal(stored).state, journal.state, 'a replay tells the same state');
      return {
        log: world.log,
        decisions: decide(journal.state).map(describe),
        writes,
        calls,
        crashes,
      };
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) throw error;
    }
  }
}

test('a crash at any write or effect repeats nothing and loses nothing', () => {
  const base = '270d5f3300000000000000000000000000000000';
  const landed713 = '29618fa700000000000000000000000000000000';
  const landed714 = '97ce7fea00000000000000000000000000000000';
  const expected = {
    log: [
      `publish_records 713-1 67eceed700000000000000000000000000000000 on ${base}`,
      `enqueue 713-1 67eceed700000000000000000000000000000000 on ${base}`,
      `publish_records 714-1 a52d985100000000000000000000000000000000 on ${landed713}`,
      `enqueue 714-1 a52d985100000000000000000000000000000000 on ${landed713}`,
      `publish_records 711-1 d9adba5100000000000000000000000000000000 on ${landed714}`,
      `enqueue 711-1 d9adba5100000000000000000000000000000000 on ${landed714}`,
    ],
    decisions: [
      'wait #715 [handed_over]: review_red (package owner worker-4), preliminary_missing (machine check)',
      'returned #711 to worker-1: merge group red (Windows)',
      'counted #714 at 97ce7fea',
      'counted #713 at 29618fa7',
    ],
  };
  const whole = runWithCrash(null);
  assert.deepEqual({ log: whole.log, decisions: whole.decisions }, expected);
  assert.equal(whole.calls, 6);
  // Four handoffs, and an intent and a result for each of the six effects, are the least there is.
  assert.ok(whole.writes > 16, `${whole.writes} writes`);

  const cuts: Cut[] = [];
  for (let n = 1; n <= whole.writes; n += 1) cuts.push(`write ${n}`);
  for (let n = 1; n <= whole.calls; n += 1) cuts.push(`effect ${n} before`, `effect ${n} after`);
  for (const cut of cuts) {
    const { log, decisions, crashes } = runWithCrash(cut);
    assert.equal(crashes, 1, `${cut} was reached`);
    assert.deepEqual({ log, decisions }, expected, `crash at ${cut}`);
  }
});

const decisionsOf = ({ journal }: Stage) => decide(journal.state).map(describe);

test('two pull requests with one head each get a preliminary decision of their own', () => {
  const first = { ...pilotPull(714), preliminary: 'red' as const };
  const second = { ...pilotPull(713), head: first.head };
  const on = stage([first, second], [handoffOf(first, 'worker-2'), handoffOf(second, 'worker-3')]);
  deliver(on);
  const refused = 'wait #714 [handed_over]: preliminary_red (package owner worker-2)';
  assert.deepEqual(decisionsOf(on), [refused, 'counted #713 at 29618fa7']);
});

test('a preliminary decision counts only for the head that was judged, not for the one asked', () => {
  const pull = { ...pilotPull(713), preliminary: 'red' as 'red' | 'green' };
  const { head } = pull;
  const on = stage([pull], [handoffOf(pull, 'worker-3')]);
  const { journal, world } = on;
  assert.match(observe(journal, world.observer, world.now).map(describe).join(), /ask #713/u);
  // The question about this head is out, and meanwhile another one is there, which is green.
  Object.assign(pull, { head: padded('beef0001'), preliminary: 'green' });
  observe(journal, world.observer, world.now);
  Object.assign(pull, { head, preliminary: 'red' });
  deliver(on);
  const refused = 'wait #713 [handed_over]: preliminary_red (package owner worker-3)';
  assert.deepEqual(decisionsOf(on), [refused]);
  assert.deepEqual(world.log, []);
});

/** Pull request 713 with its records out: then the world changes, and the controller starts again. */
function publishedThen(change: (on: Stage) => void): Stage {
  const pull = pilotPull(713);
  const on = stage([pull], [handoffOf(pull, 'worker-3')]);
  const { target, world } = on;
  while (!world.log.length) step(on.journal, target, world.observer, world.effects, world.now);
  change(on);
  on.journal = openJournal(on.storage);
  deliver(on);
  return on;
}

for (const [name, handedOverAgain] of [
  ['', false],
  [', whatever was handed over since', true],
] as const)
  test(`a foreign landing does not confirm our open entry${name}`, () => {
    const on = publishedThen((before) => {
      before.world.fault = { effect: 'enqueue', at: 'crash_before' };
      assert.throws(() => settle(before), SimulatedCrash);
      const again = handoffOf(pilotPull(713), 'worker-3', { attempt: '713-2' });
      if (handedOverAgain) handOver(before.journal, again);
      before.world.enterForeign(713);
      before.world.advance();
    });
    const stopped = 'hold: foreign_landing #713 (repository owner)';
    assert.deepEqual(decisionsOf(on), [stopped, 'counted #713 at 29618fa7']);
    assert.equal(on.world.log.length, 1);
  });

function reconcile(on: Stage): void {
  recordNext(on.journal, on.target, { type: 'reconciled', by: 'owner', note: 'looked' });
  deliver(on);
}
const RECORDS_CHANGED = 'hold: records_changed 713-1 (repository owner)';
const GIVEN_BACK = 'returned #713 to worker-3: records_changed';

test('records that are gone before the entry stop the target until a person looked', () => {
  const on = publishedThen(({ world }) => void world.records.delete('713-1'));
  assert.deepEqual(decisionsOf(on), [RECORDS_CHANGED, 'ready #713']);
  reconcile(on);
  assert.deepEqual(decisionsOf(on), ['counted #713 at 29618fa7']);
});

test('another record in the place of ours is never taken over, also after a person looked', () => {
  const on = publishedThen(({ world }) => void world.records.set('713-1', 'tip-of-somebody'));
  assert.deepEqual(decisionsOf(on), [RECORDS_CHANGED, GIVEN_BACK]);
  reconcile(on);
  assert.deepEqual(decisionsOf(on), [GIVEN_BACK]);
  assert.equal(on.world.log.length, 1);
});

for (const at of ['crash_before', 'crash_after'] as const)
  test(`another record is not taken over for an open intent either (${at})`, () => {
    const pull = pilotPull(713);
    const on = stage([pull], [handoffOf(pull, 'worker-3')]);
    on.world.fault = { effect: 'publish_records', at };
    assert.throws(() => settle(on), SimulatedCrash);
    on.world.records.set('713-1', 'tip-of-somebody');
    on.journal = openJournal(on.storage);
    deliver(on);
    assert.deepEqual(decisionsOf(on), [RECORDS_CHANGED, GIVEN_BACK]);
    reconcile(on);
    assert.deepEqual(decisionsOf(on), [GIVEN_BACK]);
    assert.ok(!on.world.log.some((line) => line.startsWith('enqueue')));
  });

test('a record of the same attempt on the same base, but for another head, is not ours', () => {
  const pull = pilotPull(713);
  const on = stage([pull], [handoffOf(pull, 'worker-3')]);
  on.world.fault = { effect: 'publish_records', at: 'crash_before' };
  assert.throws(() => settle(on), SimulatedCrash);
  const foreign = { attempt: '713-1', pullRequest: 713, head: padded('beef0001') };
  const tip = on.world.effects.tipFor({ ...foreign, base: PILOT_BASE });
  on.world.records.set('713-1', tip);
  deliver(on);
  assert.deepEqual(decisionsOf(on), [RECORDS_CHANGED, GIVEN_BACK]);
});

test('an observer that starts again is heard, whatever the one before it had numbered', () => {
  const pull = pilotPull(713);
  const { journal, world, storage, target } = stage([pull], [handoffOf(pull, 'worker-3')]);
  observe(journal, world.observer, world.now);
  const isSubmit = ({ kind }: { kind: string }) => kind === 'submit';
  assert.ok(observe(journal, world.observer, world.now).some(isSubmit));
  const later = simulate(target, PILOT_BASE, [{ ...pull, review: 'red' }]);
  assert.ok(!observe(openJournal(storage), later.observer, later.now).some(isSubmit));
});

test('records published on one base enter nothing on the next one', () => {
  const on = publishedThen(({ world, target }) => {
    const base = padded('c0ffee01');
    world.moveBase(base, 'green');
    const about = { target: targetKey(target), attempt: '713-1', pullRequest: 713, base };
    const { head } = pilotPull(713);
    world.observer([{ kind: 'ask_preliminary', ...about, head, pin: 'pin-of-the-pilot' }], 0);
  });
  assert.deepEqual(decisionsOf(on), [
    'wait #713 [handed_over]: records_superseded (package owner worker-3)',
  ]);
  assert.equal(on.world.log.length, 1);
});

test('the source of the controller holds no write path', () => {
  const folder = new URL('../delivery-controller/', import.meta.url);
  const forbidden =
    /mutation|['"\s]-X\b|--method|\bgit push\b|['"]push['"]\s*,|submitToQueue|submitSteps|ENQUEUE_MUTATION|runPinned|\bfetch\(/iu;
  const files = readdirSync(folder);
  assert.ok(files.includes('github.ts'));
  for (const file of files) {
    const source = readFileSync(new URL(file, folder), 'utf8');
    assert.doesNotMatch(source, forbidden, file);
    // One place starts a program, and that program is `gh api`, which GETs unless told otherwise.
    const starts = [...source.matchAll(/\bspawnSync\((.*), \{/gu)].map(([, call]) => call);
    assert.deepEqual(
      starts,
      file === 'github.ts' ? ["'gh', ['api', `--hostname=${HOST}`, ...args]"] : [],
      file,
    );
  }
});
