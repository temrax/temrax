import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalJson, createJournal, readGreenRecord, indexJournals } from '../src/index.ts';
import { cachedRun } from './support/green-tree-cache.ts';
import { earlierRunId } from './support/earlier-runs.ts';
import { testStep } from './support/world.ts';

type Fixture = Awaited<ReturnType<typeof cachedRun>>;

function oneStep(t: TestContext) {
  return cachedRun(t, () => {}, {
    groups: [{ group: 'toy-alpha', steps: [testStep('toy/test/alpha.test.ts')] }],
  });
}

// Copy one completed dispatch under another tree. Its green pointer cannot win, but
// the journal and all three linked records must still be checked.
async function history(fixture: Fixture) {
  const { journal, store } = fixture.execution;
  const original = await readGreenRecord(store, fixture.green);
  assert.ok(original);
  const first = (await indexJournals(journal, '', store, fixture.admission.store))![0]!;
  const end = first.terminal;
  assert.ok(end?.entry === 'end' && end.record.origin === 'fresh');
  const receipt = end.record.receipt;
  const save = (value: unknown) => store.put(Buffer.from(canonicalJson(value)));
  const binding = { ...original.binding, tree: 'f'.repeat(original.binding.tree.length) };
  assert.notEqual(binding.tree, original.binding.tree);
  return async (n: number, outcome: 'passed' | 'failed' = 'passed') => {
    const run = earlierRunId(n);
    const dispatch = await save({
      ...first.dispatch,
      binding,
      run,
      startedAt: '2026-12-04T11:00:00.000Z',
    });
    const exit = outcome === 'passed' ? 0 : 1;
    const endedAt = '2026-12-04T11:00:01.000Z';
    const execution = await save({ ...end.execution, dispatch, exit, endedAt });
    const record = await save({
      ...end.record,
      run,
      outcome,
      receipt: { ...receipt, dispatch, exit, endedAt },
    });
    const writer = createJournal(journal, run);
    try {
      writer.append({ entry: 'start', sequence: 1, dispatch });
      writer.append({ entry: 'end', sequence: 1, dispatch, execution, record });
    } finally {
      writer.close();
    }
    const steps = [{ step: first.dispatch.step, record }];
    const green = await save({ ...original, binding, run, steps, finishedAt: endedAt });
    if (outcome === 'passed')
      writeFileSync(join(journal, run, 'green'), JSON.stringify({ green }) + '\n');
    return { file: join(journal, run, 'journal'), dispatch, execution, record, green };
  };
}

test('delivery prefers the newest intact original and falls back when its inputs differ', async (t) => {
  const fixture = await oneStep(t);
  writeFileSync(fixture.installed, 'b');
  assert.equal(await fixture.lookup(), null);
  const next = await fixture.verify();
  assert.ok(next.green);
  assert.equal(await fixture.lookup(), next.green);
  writeFileSync(fixture.installed, 'a');
  assert.equal(await fixture.lookup(), fixture.green);
});

test('a newer failed overlapping run without a pointer blocks the original', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  assert.equal(await fixture.lookup(), fixture.green);
  await add(1, 'failed');
  assert.equal(await fixture.lookup(), null);
});

test('a newer overlapping open start blocks even on a tree excluded by discovery', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  const { file } = await add(1);
  const full = readFileSync(file, 'utf8');
  assert.equal(await fixture.lookup(), fixture.green);
  writeFileSync(file, full.split('\n').slice(0, 2).join('\n') + '\n');
  assert.equal(await fixture.lookup(), null);
  writeFileSync(file, full);
  assert.equal(await fixture.lookup(), fixture.green);
});

test('a missing journal, torn line or unreadable linked record invalidates even an excluded run', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  const { file, execution } = await add(1);
  const full = readFileSync(file, 'utf8');
  renameSync(file, file + '.saved');
  assert.equal(await fixture.lookup(), null);
  renameSync(file + '.saved', file);
  writeFileSync(file, full.slice(0, -1));
  assert.equal(await fixture.lookup(), null);
  writeFileSync(file, full);
  const { store } = fixture.execution;
  for (const invalid of [null, Buffer.from('damaged'), new Error('unreadable')]) {
    assert.equal(
      await fixture.lookup({
        store: {
          ...store,
          async get(digest) {
            if (digest !== execution) return store.get(digest);
            if (invalid instanceof Error) throw invalid;
            return invalid;
          },
        },
      }),
      null,
    );
  }
  assert.equal(await fixture.lookup(), fixture.green);
});

test('a fallback sees a run that started after the first candidate was checked', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  writeFileSync(fixture.installed, 'b');
  assert.ok((await fixture.verify()).green);
  writeFileSync(fixture.installed, 'a');
  const { store } = fixture.execution;
  let checks = 0;
  let restore: (() => void) | undefined;
  const answer = await fixture.lookup({
    store: {
      ...store,
      async get(digest) {
        if (digest === fixture.green && ++checks === 2) {
          const { file } = await add(1);
          const full = readFileSync(file, 'utf8');
          restore = () => writeFileSync(file, full);
          writeFileSync(file, full.split('\n').slice(0, 2).join('\n') + '\n');
        }
        return store.get(digest);
      },
    },
  });
  assert.ok(restore);
  assert.equal(answer, null);
  restore();
  assert.equal(await fixture.lookup(), fixture.green);
});

test('a different profile or plan rules out the original before any dispatch read', async (t) => {
  const fixture = await oneStep(t);
  const { store } = fixture.execution;
  const { basePlan } = fixture.admission;
  const reads: string[] = [];
  const measured = {
    ...store,
    async get(digest: string) {
      reads.push(digest);
      return store.get(digest);
    },
  };
  for (const change of [
    { profile: 'f'.repeat(64) },
    { basePlan: { ...basePlan, adapter: { ...basePlan.adapter, version: 2 } } },
  ]) {
    assert.equal(await fixture.lookup({ store: measured }, change), null);
    assert.deepEqual(reads.splice(0), [fixture.green]);
  }
  assert.equal(await fixture.lookup({ store: measured }), fixture.green);
  assert.ok(reads.some((digest) => digest !== fixture.green));
});

test('a fallback refuses damage to evidence even when its journal has not changed', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  const { execution } = await add(1);
  writeFileSync(fixture.installed, 'b');
  assert.ok((await fixture.verify()).green);
  writeFileSync(fixture.installed, 'a');
  const { store } = fixture.execution;
  let reads = 0;
  const damaged = {
    ...store,
    async get(digest: string) {
      if (digest === execution && ++reads > 1) return Buffer.from('damaged');
      return store.get(digest);
    },
  };
  assert.equal(await fixture.lookup({ store: damaged }), null);
  assert.ok(reads > 1);
  assert.equal(await fixture.lookup(), fixture.green);
});

test('delivery decodes stored runs once at both history sizes', async (t) => {
  const fixture = await oneStep(t);
  const add = await history(fixture);
  let runs = 1;
  const old = new Set<string>();
  for (const count of [5, 200]) {
    while (runs < count) {
      const { green, dispatch, execution, record } = await add(runs++);
      for (const digest of [green, dispatch, execution, record]) old.add(digest);
    }
    const parse = JSON.parse;
    let decoded = 0;
    const reads = new Map<string, number>();
    const { store } = fixture.execution;
    const measured = {
      ...store,
      async get(digest: string) {
        reads.set(digest, (reads.get(digest) ?? 0) + 1);
        return store.get(digest);
      },
    };
    const counter = t.mock.method(JSON, 'parse', (...args: Parameters<typeof parse>) => {
      const value = parse(...args);
      if (
        value !== null &&
        typeof value === 'object' &&
        (['run', 'start', 'end', 'interrupted'].includes(value.entry) ||
          ['dispatch', 'step-record', 'verify-execution', 'green-record'].includes(value.kind))
      )
        decoded++;
      return value;
    });
    try {
      assert.equal(await fixture.lookup({ store: measured }), fixture.green);
    } finally {
      counter.mock.restore();
    }
    for (const digest of old) assert.equal(reads.get(digest), 1);
    // One header, two journal lines and five evidence parses per dispatch.
    // The schema reader parses each green twice, including the fresh recheck.
    assert.equal(decoded, 10 * count + 2);
    t.diagnostic(JSON.stringify({ count, decoded }));
  }
});
