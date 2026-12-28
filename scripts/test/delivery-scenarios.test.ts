// The replay of the pilot and of the cases next to it, a crash at every point of a run, and the
// proof from the source that the controller holds no way to write to GitHub or Git.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { giveCommand } from '../delivery-controller/commands.ts';
import { describe, observe, runUntilIdle } from '../delivery-controller/controller.ts';
import type { EffectIntent, Effects } from '../delivery-controller/effects.ts';
import type { Command } from '../delivery-controller/model.ts';
import { handOver } from '../delivery-controller/handoff.ts';
import { openJournal, type Storage } from '../delivery-controller/journal.ts';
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
import { SCENARIOS } from '../delivery-controller/scenarios.ts';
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
  const cutting = (effect: (intent: EffectIntent) => void) => (intent: EffectIntent) => {
    calls += 1;
    const call = calls;
    crashAt(`effect ${call} before`);
    effect(intent);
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
