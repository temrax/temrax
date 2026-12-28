// The executable example: what happened in the pilot and what can go wrong, each case next to the
// same input with the one fact made good. Every expectation is written by hand.
import { isDeepStrictEqual } from 'node:util';

import { describe, observe, runUntilIdle, shortened } from './controller.ts';
import { handOver } from './handoff.ts';
import { openJournal, readLines, type Journal, type Storage } from './journal.ts';
import type { ControllerEvent, Handoff, Result, Target } from './model.ts';
import { handoffOf, PILOT, PILOT_BASE, PILOT_TARGET, padded, pilotPull } from './pilot.ts';
import { decide, reduce } from './policy.ts';
import {
  memoryStorage,
  simulate,
  SimulatedCrash,
  type SimulatedPull,
  type World,
} from './simulated.ts';

export interface Outcome {
  readonly decisions: readonly string[];
  /** What reached the simulated queue and records, in order. */
  readonly effects: readonly string[];
}

export interface Scenario {
  readonly name: string;
  readonly title: string;
  readonly run: () => Outcome;
  readonly expected: Outcome;
}

export interface Stage {
  readonly world: World;
  readonly target: Target;
  readonly storage: Storage;
  journal: Journal;
}

export function stage(
  pulls: readonly SimulatedPull[],
  handoffs: readonly Handoff[],
  target = PILOT_TARGET,
): Stage {
  const storage = memoryStorage();
  const journal = openJournal(storage);
  for (const handoff of handoffs) handOver(journal, handoff);
  return { world: simulate(target, PILOT_BASE, pulls), target, storage, journal };
}

/** Everything the controller can do while the world stands still. */
export function settle({ journal, target, world }: Stage): void {
  runUntilIdle(journal, target, world.observer, world.effects, world.now);
}

/**
 * Settles until the world has nothing running; a crash starts again from what is stored. At the end
 * the stored journal must tell the same state as the one that ran.
 */
export function deliver(on: Stage): string[] {
  const afterCrash: string[] = [];
  for (;;) {
    try {
      settle(on);
      if (on.world.advance()) continue;
      const [live, replayed] = [on.journal, openJournal(on.storage)].map(({ state }) => state);
      if (!isDeepStrictEqual(live, replayed)) throw new Error('the journal tells another state');
      return afterCrash;
    } catch (error) {
      if (!(error instanceof SimulatedCrash)) throw error;
      on.journal = openJournal(on.storage);
      const next = decide(on.journal.state).find(({ kind }) => kind === 'read_back');
      if (next) afterCrash.push(`after the crash: ${describe(next)}`);
    }
  }
}

function outcomeOf(on: Stage, first: readonly string[] = []): Outcome {
  return {
    decisions: [...first, ...decide(on.journal.state).map(describe)],
    effects: on.world.log.map(shortened),
  };
}

const NEXT: SimulatedPull = {
  pullRequest: 717,
  head: padded('717a0001'),
  group: padded('717b0001'),
};
const NEXT_EFFECTS = [
  'publish_records 717-1 717a0001 on 270d5f33',
  'enqueue 717-1 717a0001 on 270d5f33',
];
const NEXT_COUNTED: Outcome = {
  decisions: ['counted #717 at 717b0001'],
  effects: NEXT_EFFECTS,
};

/** Pull request 717 alone, with this fact changed. */
function only(changed: Partial<SimulatedPull> = {}): Stage {
  const pull = { ...NEXT, ...changed };
  return stage([pull], [handoffOf(pull, 'worker-6')]);
}

/** Pull request 715 at its first head and 717 behind it. */
function reviewed(review: Result): Outcome {
  const first = { ...pilotPull(715), head: padded('f643796c'), review };
  const on = stage([first, NEXT], [handoffOf(first, 'worker-4'), handoffOf(NEXT, 'worker-6')]);
  deliver(on);
  return outcomeOf(on);
}

const BOTH_COUNTED: Outcome = {
  decisions: ['counted #715 at 1aa32f58', 'counted #717 at 717b0001'],
  effects: [
    'publish_records 715-1 f643796c on 270d5f33',
    'enqueue 715-1 f643796c on 270d5f33',
    'publish_records 717-1 717a0001 on 1aa32f58',
    'enqueue 717-1 717a0001 on 1aa32f58',
  ],
};

/** The preliminary decision is there while the audit still runs; then something changes. */
function afterDecision(change: (world: World) => void): Outcome {
  const on = only();
  on.world.setAudit(PILOT_BASE, 'pending');
  settle(on);
  change(on.world);
  const decisions = observe(on.journal, on.world.observer, on.world.now).map(describe);
  settle(on);
  return { decisions, effects: outcomeOf(on).effects };
}

function deliveredTwice(): Outcome {
  const on = only();
  deliver(on);
  const { events } = readLines(on.storage.read());
  const repeated: readonly ControllerEvent[] = [...events, ...events.slice(3), ...events];
  for (const event of repeated) on.journal.record(event);
  settle(on);
  return {
    decisions: [
      ...decide(reduce(repeated)).map(describe),
      `new journal lines: ${on.journal.length - events.length}`,
    ],
    effects: outcomeOf(on).effects,
  };
}

function handedOverAgain(attempt: string): Outcome {
  const pull = pilotPull(711);
  const on = stage([pull], [handoffOf(pull, 'worker-1')]);
  deliver(on);
  handOver(on.journal, handoffOf(pull, 'worker-1', { attempt }));
  settle(on);
  return outcomeOf(on);
}

function withFault(fault: World['fault']): Outcome {
  const on = only();
  on.world.fault = fault;
  return outcomeOf(on, deliver(on));
}

function reconciledByPerson(): Outcome {
  const on = only();
  on.world.fault = { effect: 'enqueue', at: 'unknown' };
  settle(on);
  on.world.unreadable = false;
  const by = { by: 'owner', note: 'the queue answers again' };
  on.journal.record({ type: 'reconciled', id: 'reconciled-1', target: on.target, ...by });
  return outcomeOf(on, deliver(on));
}

function withForeignEntry(entries: readonly number[]): Outcome {
  const on = only();
  for (const entry of entries) on.world.enterForeign(entry);
  deliver(on);
  return outcomeOf(on);
}

/** 714 lands with this audit; 713 calls itself a repair; a second target has work of its own. */
function afterPredecessor(audit: Result): Outcome {
  const [first, second] = [{ ...pilotPull(714), audit }, pilotPull(713)];
  const claims = { note: 'repair: please let this through', evidence: ['label:repair'] };
  const on = stage(
    [first, second],
    [handoffOf(first, 'worker-2'), handoffOf(second, 'worker-3', claims)],
  );
  const target = { repositoryId: 2, ref: 'refs/heads/main' };
  const elsewhere = stage([NEXT], [handoffOf(NEXT, 'worker-6', { target })], target);
  deliver(on);
  deliver(elsewhere);
  const events = [on, elsewhere].flatMap(({ storage }) => readLines(storage.read()).events);
  return {
    decisions: decide(reduce(events)).map(describe),
    effects: [...outcomeOf(on).effects, ...outcomeOf(elsewhere).effects],
  };
}

function withAudit(change: (world: World) => void): Outcome {
  const on = only();
  change(on.world);
  settle(on);
  return outcomeOf(on);
}

function auditHolds(name: string, title: string, reason: string, result: Result): Scenario {
  return {
    name,
    title,
    run: () => withAudit((world) => world.setAudit(PILOT_BASE, result)),
    expected: { decisions: [`hold: ${reason}`, 'ready #717'], effects: [] },
  };
}

const DECIDES = 'the repository owner has to decide, no repair is authorised here';

export const SCENARIOS: readonly Scenario[] = [
  {
    name: 'pilot',
    title: 'the five recorded queue attempts, in order',
    run() {
      const on = stage(
        PILOT,
        PILOT.map((pull) => handoffOf(pull, pull.owner)),
      );
      deliver(on);
      return outcomeOf(on);
    },
    expected: {
      decisions: [
        'returned #711 to worker-1: merge group red (Windows)',
        'counted #714 at 97ce7fea',
        'counted #713 at 29618fa7',
        'counted #715 at 1aa32f58',
        'returned #716 to worker-5: merge group red (Windows)',
      ],
      effects: [
        'publish_records 711-1 d9adba51 on 270d5f33',
        'enqueue 711-1 d9adba51 on 270d5f33',
        'publish_records 714-1 a52d9851 on 270d5f33',
        'enqueue 714-1 a52d9851 on 270d5f33',
        'publish_records 713-1 67eceed7 on 97ce7fea',
        'enqueue 713-1 67eceed7 on 97ce7fea',
        'publish_records 715-1 950395b8 on 29618fa7',
        'enqueue 715-1 950395b8 on 29618fa7',
        'publish_records 716-1 075e626a on 1aa32f58',
        'enqueue 716-1 075e626a on 1aa32f58',
      ],
    },
  },
  {
    name: 'a',
    title: 'the workflow is green, but its mandatory queue-gate job was skipped (a draft run)',
    run() {
      const on = only({ queueGate: 'skipped' });
      deliver(on);
      return outcomeOf(on);
    },
    expected: {
      decisions: [
        'wait #717 [handed_over]: queue_gate_skipped (package owner worker-6), preliminary_missing (machine check)',
      ],
      effects: [],
    },
  },
  {
    name: 'a, made good',
    title: 'the same job ran and is green',
    run() {
      const on = only();
      deliver(on);
      return outcomeOf(on);
    },
    expected: NEXT_COUNTED,
  },
  {
    name: 'b',
    title: 'tests are green, the review asks for changes; other work goes on',
    run: () => reviewed('red'),
    expected: {
      decisions: [
        'wait #715 [handed_over]: review_red (package owner worker-4), preliminary_missing (machine check)',
        'counted #717 at 717b0001',
      ],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'b, made good',
    title: 'the review approves',
    run: () => reviewed('green'),
    expected: BOTH_COUNTED,
  },
  {
    name: 'c',
    title: 'the base moved after the preliminary decision, which is asked for again',
    run: () => afterDecision((world) => world.moveBase(padded('c0ffee01'), 'green')),
    expected: {
      decisions: [
        'wait #717 [in_preparation]: preliminary_superseded (machine check)',
        'ask #717: preliminary decision at 717a0001 on c0ffee01',
      ],
      effects: ['publish_records 717-1 717a0001 on c0ffee01', 'enqueue 717-1 717a0001 on c0ffee01'],
    },
  },
  {
    name: 'c, made good',
    title: 'the base stayed and its audit turned green',
    run: () => afterDecision((world) => world.setAudit(PILOT_BASE, 'green')),
    expected: {
      decisions: ['submit #717: publish_records at 717a0001 on 270d5f33'],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'd',
    title: 'no model is available: the missing review is named, everything else goes on',
    run: () => reviewed('missing'),
    expected: {
      decisions: [
        'wait #715 [handed_over]: review_missing (reviewer), preliminary_missing (machine check)',
        'counted #717 at 717b0001',
      ],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'd, made good',
    title: 'the review was made',
    run: () => reviewed('green'),
    expected: BOTH_COUNTED,
  },
  {
    name: 'e',
    title: 'all events arrive again, in repeated batches',
    run: deliveredTwice,
    expected: {
      decisions: ['counted #717 at 717b0001', 'new journal lines: 0'],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'e, same attempt',
    title: 'a dropped attempt is handed over again under its old ID',
    run: () => handedOverAgain('711-1'),
    expected: {
      decisions: ['returned #711 to worker-1: merge group red (Windows)'],
      effects: ['publish_records 711-1 d9adba51 on 270d5f33', 'enqueue 711-1 d9adba51 on 270d5f33'],
    },
  },
  {
    name: 'e, new attempt',
    title: 'the owner hands it over as a new attempt',
    run: () => handedOverAgain('711-2'),
    expected: {
      decisions: [
        'hold: queue_busy (machine check), submission_in_flight #711 (machine check)',
        'returned #711 to worker-1: merge group red (Windows)',
      ],
      effects: [
        'publish_records 711-1 d9adba51 on 270d5f33',
        'enqueue 711-1 d9adba51 on 270d5f33',
        'publish_records 711-2 d9adba51 on 270d5f33',
        'enqueue 711-2 d9adba51 on 270d5f33',
      ],
    },
  },
  {
    name: 'f',
    title: 'a crash after the records are out and before the queue entry',
    run: () => withFault({ effect: 'publish_records', at: 'crash_after' }),
    expected: {
      decisions: ['after the crash: read back #717: publish_records', 'counted #717 at 717b0001'],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'f, made good',
    title: 'no crash',
    run: () => withFault(null),
    expected: NEXT_COUNTED,
  },
  {
    name: 'g',
    title: 'the answer to the queue entry is lost: read back, not repeated',
    run: () => withFault({ effect: 'enqueue', at: 'answer_lost' }),
    expected: NEXT_COUNTED,
  },
  {
    name: 'g, request lost',
    title: 'the request itself never arrived: read back as absent, done once more',
    run: () => withFault({ effect: 'enqueue', at: 'request_lost' }),
    expected: NEXT_COUNTED,
  },
  {
    name: 'g, unknown',
    title: 'the read-back cannot tell either: the target stops',
    run: () => withFault({ effect: 'enqueue', at: 'unknown' }),
    expected: {
      decisions: ['hold: enqueue_unknown 717-1 (repository owner)', 'counted #717 at 717b0001'],
      effects: NEXT_EFFECTS,
    },
  },
  {
    name: 'g, reconciled',
    title: 'a person has looked and the read-back answers again',
    run: reconciledByPerson,
    expected: NEXT_COUNTED,
  },
  {
    name: 'h',
    title: 'a queue entry that nobody here made stops the target',
    run: () => withForeignEntry([900]),
    expected: {
      decisions: [
        'hold: foreign_queue_entry #900 (repository owner), queue_busy (machine check)',
        'ready #717',
      ],
      effects: [],
    },
  },
  {
    name: 'h, made good',
    title: 'the queue is empty',
    run: () => withForeignEntry([]),
    expected: NEXT_COUNTED,
  },
  {
    name: 'i',
    title: 'the predecessor landed with a red audit; a claimed repair and a second target',
    run: () => afterPredecessor('red'),
    expected: {
      decisions: [
        `hold: audit_red 97ce7fea (repository owner); ${DECIDES}`,
        'ready #713',
        'awaiting audit #714 at 97ce7fea: audit_red 97ce7fea (repository owner)',
        'counted #717 at 717b0001',
      ],
      effects: [
        'publish_records 714-1 a52d9851 on 270d5f33',
        'enqueue 714-1 a52d9851 on 270d5f33',
        ...NEXT_EFFECTS,
      ],
    },
  },
  {
    name: 'i, made good',
    title: 'the audit of the predecessor is green',
    run: () => afterPredecessor('green'),
    expected: {
      decisions: [
        'counted #714 at 97ce7fea',
        'counted #713 at 29618fa7',
        'counted #717 at 717b0001',
      ],
      effects: [
        'publish_records 714-1 a52d9851 on 270d5f33',
        'enqueue 714-1 a52d9851 on 270d5f33',
        'publish_records 713-1 67eceed7 on 97ce7fea',
        'enqueue 713-1 67eceed7 on 97ce7fea',
        ...NEXT_EFFECTS,
      ],
    },
  },
  auditHolds('j, missing', 'no audit', 'audit_missing 270d5f33 (machine check)', 'missing'),
  auditHolds('j, pending', 'it still runs', 'audit_pending 270d5f33 (machine check)', 'pending'),
  auditHolds(
    'j, skipped',
    'it was skipped',
    'audit_skipped 270d5f33 (repository owner)',
    'skipped',
  ),
  auditHolds(
    'j, newer red',
    'a green attempt is superseded by a newer red one',
    `audit_red 270d5f33 (repository owner); ${DECIDES}`,
    'red',
  ),
  {
    name: 'j, another commit',
    title: 'only the commit before the current base has a green audit',
    run: () => withAudit((world) => world.moveBase(padded('c0ffee01'))),
    expected: {
      decisions: ['hold: audit_superseded c0ffee01 (machine check)', 'ready #717'],
      effects: [],
    },
  },
  {
    name: 'j, made good',
    title: 'the audit of exactly this commit is green',
    run: () => withAudit(() => undefined),
    expected: {
      decisions: ['hold: queue_busy (machine check), submission_in_flight #717 (machine check)'],
      effects: NEXT_EFFECTS,
    },
  },
];
