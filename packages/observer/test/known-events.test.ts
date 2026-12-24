// What a collection leaves out before the inbox changes nothing: the journal has the same lines as
// when every event goes through the inbox. Every name and value is invented.
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ObservationSettings } from '@temrax/core/observation';
import type { JournalEntry, ObserverEvent } from '@temrax/schema/observer-event';
import { journalLines, leaveOutKnown, readJournal } from '../src/index.ts';
import {
  inboxFiles,
  intervention,
  observation,
  usage,
  world,
  type Observation,
} from './support/world.ts';

const observedAt = '2026-01-02T03:04:06Z';
const clock = () => new Date('2026-01-02T03:04:07Z');
type Event = Record<string, any>;
type Settings = Partial<ObservationSettings>;

const linesOf = async ({ destination }: Observation) => {
  const lines: string[] = [];
  for await (const line of destination.lines()) lines.push(line);
  return lines;
};
const sortOut = (observer: Observation, events: readonly unknown[]) => {
  const { root, settings, stream, destination } = observer;
  const seen = new Map<string, JournalEntry>();
  return leaveOutKnown(events, { root, settings, stream, destination, observedAt, seen });
};
const changed = (event: Event, change: (copy: Event) => void) => {
  const copy = structuredClone(event);
  change(copy);
  return copy;
};
const usageV2 = (eventId: string, change: (copy: Event) => void = () => {}) =>
  changed(usage(eventId), (copy) => {
    copy.schemaVersion = 2;
    copy.source.clientVersion = null;
    const facts = { effort: 'high', contextWindow: null, contextTokens: 10, cacheWriteTiers: null };
    Object.assign(copy.payload, facts);
    change(copy);
  });

const id = 'c'.repeat(64);
const plain = usage(id);
const own = intervention({ eventId: id, session: 'example-session' });
const uuid = '0f0e0d0c-0b0a-4908-8706-050403020100';
const webToken = ['eyJexample0', 'example1', 'example2'].join('.');
const gapOf = (adapter: string) =>
  changed(plain, (copy) => {
    Object.assign(copy, { kind: 'gap', context: {} });
    copy.source.adapter = adapter;
    copy.payload = { dimension: 'source', reason: 'invalid_record', records: 1 };
  });
const operationOf = (role: string) =>
  changed(plain, (copy) => {
    Object.assign(copy, { kind: 'time_span', context: { role }, occurredAt: observedAt });
    copy.source.adapter = 'observe-emit';
    const span = { span: id, edge: 'start', phase: 'review' };
    copy.payload = { ...span, activity: 'work', waitReason: null };
  });
interface Case {
  readonly held: readonly Event[];
  readonly events: readonly unknown[];
  /** How many of the events need not go through the inbox. */
  readonly known: number;
  /** An older version stored it, whose filter knew fewer rules. */
  readonly unfiltered?: true;
  /** The gap of a refused inbox file is named after the file, whose name is random. */
  readonly namedByFile?: true;
  readonly before?: Settings;
  readonly settings?: Settings;
  /** What another writer or a collection that was stopped left in the inbox. */
  readonly waiting?: readonly Event[];
}
const cases: Readonly<Record<string, Case>> = {
  'the same event': { held: [plain], events: [plain], known: 1 },
  'the same event of a session': { held: [own], events: [own], known: 1 },
  'its fields in another order': {
    held: [plain],
    events: [Object.fromEntries(Object.entries(plain).toReversed())],
    known: 1,
  },
  'another version of its reader': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.source.adapterVersion = 2))],
    known: 1,
  },
  'a newer form of the same facts': { held: [plain], events: [usageV2(id)], known: 1 },
  'a new event': { held: [plain], events: [usage('d'.repeat(64))], known: 0 },
  'other content': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.payload.tokens.output = 3))],
    known: 0,
  },
  'a fuller reading, then both again': {
    held: [plain, changed(plain, (copy) => (copy.payload.billing = 'api'))],
    events: [changed(plain, (copy) => (copy.payload.billing = 'api'))],
    known: 1,
  },
  'a fuller reading': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.payload.billing = 'api'))],
    known: 0,
  },
  'two readings in one run that contradict each other': {
    held: [plain],
    events: [usageV2(id), usageV2(id, (copy) => (copy.payload.effort = 'low'))],
    known: 0,
  },
  'a reading that contradicts one in the inbox': {
    held: [plain],
    waiting: [usageV2(id)],
    events: [usageV2(id, (copy) => (copy.payload.effort = 'low'))],
    known: 0,
  },
  'a secret in what no comparison reads': {
    held: [plain],
    events: [usageV2(id, (copy) => (copy.source.clientVersion = 'token=example'))],
    known: 0,
  },
  'an identifier that the filter replaces': {
    held: [changed(plain, (copy) => (copy.context.run = uuid))],
    events: [changed(plain, (copy) => (copy.context.run = uuid))],
    known: 0,
  },
  'a note that the filter rewrites': {
    held: [intervention({ eventId: id, note: 'See /toy/example/plan' })],
    events: [intervention({ eventId: id, note: 'See /toy/example/plan' })],
    known: 0,
    settings: { freeText: true },
  },
  'a step of a role that the project no longer has': {
    held: [operationOf('example-role')],
    events: [operationOf('example-role')],
    known: 0,
    unfiltered: true,
    namedByFile: true,
  },
  'an identifier that a stored event still has': {
    held: [changed(plain, (copy) => (copy.context.run = uuid))],
    events: [changed(plain, (copy) => (copy.context.run = uuid))],
    known: 0,
    unfiltered: true,
  },
  'a secret that a stored event still has': {
    held: [changed(plain, (copy) => (copy.payload.model = webToken))],
    events: [changed(plain, (copy) => (copy.payload.model = webToken))],
    known: 0,
    unfiltered: true,
  },
  'a process event that no longer counts as one': {
    held: [changed(plain, (copy) => (copy.source.adapter = 'process-change'))],
    events: [changed(plain, (copy) => (copy.source.adapter = 'process-change'))],
    known: 0,
    unfiltered: true,
    namedByFile: true,
  },
  'a gap that can stand for several': {
    held: [gapOf('router-work-result')],
    events: [gapOf('router-work-result')],
    known: 0,
  },
  'a newer form of what the collector forms itself': {
    held: [gapOf('architect-window')],
    events: [
      changed(gapOf('architect-window'), (copy) => {
        copy.schemaVersion = 2;
        copy.source.clientVersion = null;
      }),
    ],
    known: 0,
  },
  'a time that is none': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.observedAt = 'yesterday'))],
    known: 0,
  },
  'no valid event': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.payload.model = 5)), { eventId: id }, null, 7],
    known: 0,
  },
  'an event of the other stream': {
    held: [plain],
    events: [changed(plain, (copy) => (copy.stream = 'evaluation'))],
    known: 0,
  },
  'a note, with free text switched off since': {
    held: [intervention({ eventId: id, note: 'An invented note' })],
    events: [intervention({ eventId: id, note: 'An invented note' }), plain],
    known: 0,
    before: { freeText: true },
  },
};

async function collected(t: TestContext, one: Case, sorted: boolean) {
  const root = world(t, { repository: false });
  for (const held of one.held) {
    const earlier = observation(root, one.before ?? one.settings);
    if (one.unfiltered) {
      const { tip } = await readJournal(earlier.destination);
      const at = clock().toISOString();
      await earlier.destination.appendAll(
        journalLines(tip, [held as ObserverEvent], at, true).lines,
      );
      continue;
    }
    earlier.emit(held);
    await earlier.collect({ clock });
  }
  const observer = observation(root, one.settings);
  for (const event of one.waiting ?? []) observer.emit(event);
  const { rest, known } = sorted
    ? await sortOut(observer, one.events)
    : { rest: one.events, known: 0 };
  const outcomes = rest.map((event) => observer.emit(event));
  const result = await observer.collect({ clock });
  const { status, appended, refused, olderReadingKept } = result;
  return {
    known,
    said: { status, appended, refused, olderReadingKept },
    refusals: outcomes.filter((outcome) => outcome.status !== 'written'),
    journal: (await linesOf(observer)).map((line) =>
      one.namedByFile ? JSON.parse(line, (key, value) => (key === 'eventId' ? null : value)) : line,
    ),
  };
}

for (const [name, one] of Object.entries(cases))
  test(`the journal is the same with and without the way through the inbox: ${name}`, async (t) => {
    const whole = await collected(t, one, false);
    const { known, ...sorted } = await collected(t, one, true);
    assert.deepEqual({ ...sorted, known: 0 }, whole);
    assert.equal(known, one.known);
  });

test('what is new waits in the inbox when a collection is stopped, and is stored once', async (t) => {
  const observer = observation(world(t, { repository: false }));
  observer.emit(plain);
  await observer.collect();
  const added = usage('d'.repeat(64));
  const first = await sortOut(observer, [plain, added]);
  assert.deepEqual(first, { rest: [added], known: 1 });
  for (const event of first.rest) observer.emit(event);
  assert.equal(inboxFiles(observer.inbox()).length, 1);
  // Stopped here. The next run reads the same sources, and another one is faster than both.
  const second = await sortOut(observer, [plain, added]);
  assert.deepEqual(second, { rest: [added], known: 1 });
  assert.equal((await observation(observer.root).collect()).appended, 1);
  for (const event of second.rest) observer.emit(event);
  assert.equal((await observer.collect()).appended, 0);
  assert.equal((await linesOf(observer)).length, 2);
  assert.deepEqual(await sortOut(observer, [plain, added]), { rest: [], known: 2 });
});

test('a journal that cannot be continued leaves every event for the inbox', async (t) => {
  const observer = observation(world(t, { repository: false }));
  observer.emit(plain);
  await observer.collect();
  const folder = join(observer.streamFolder(), 'journal');
  const [line] = await linesOf(observer);
  const [segment] = readdirSync(folder);
  writeFileSync(join(folder, segment!), `${line}\n${line}\n`);
  assert.equal((await readJournal(observer.destination)).outOfChain, 1);
  assert.deepEqual(await sortOut(observer, [plain]), { rest: [plain], known: 0 });
  // A line that is no entry is not held, so its event goes the whole way.
  writeFileSync(join(folder, segment!), `${line!.replace('toy-model-1', 'toy model')}\n`);
  assert.deepEqual(await sortOut(observer, [plain]), { rest: [plain], known: 0 });
  writeFileSync(join(folder, segment!), `${line}\n`);
  assert.deepEqual(await sortOut(observer, [plain]), { rest: [], known: 1 });
});
