import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireLock, collect, readJournal } from '../src/index.ts';
import { event, sha256 } from './support/events.ts';
import { intervention, observation, world } from './support/world.ts';

const project = sha256('toy');
const landing = {
  pullRequest: 7,
  delivery: 'TOY.1',
  commit: 'a'.repeat(40),
  tree: 'b'.repeat(40),
  mergedAt: '2026-01-01T00:00:00Z',
};

function fixture(t: TestContext) {
  const observer = observation(world(t, { repository: false }), { destination: 'file' });
  const { root, settings, stream, destination } = observer;
  const folder = observer.streamFolder();
  mkdirSync(folder, { recursive: true });
  const options = { root, settings, stream, destination, project };
  return { observer, options, folder };
}

for (const state of ['covered', 'other pull', 'other commit', 'new input'] as const) {
  test(`a foreground collection waits for the writer and checks its journal: ${state}`, async (t) => {
    const { observer, options } = fixture(t);
    const { delivery, commit, pullRequest, mergedAt } = landing;
    const digest = sha256(`${pullRequest}\n${commit}`);
    const merged = event(
      'merge',
      { delivery, commit },
      {
        adapter: 'github-pull',
        context: { delivery },
        at: mergedAt,
        eventId: sha256(['github-pull', digest, 'merge', 'landing'].join('\n')),
      },
    );
    observer.emit(merged);
    // Pause a real collector after it has read the inbox, with its lease still held.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const writer = collect({
      ...options,
      destination: {
        ...options.destination,
        async appendAll(lines) {
          entered.resolve();
          await release.promise;
          await options.destination.appendAll(lines);
        },
      },
    });
    await entered.promise;
    // Our copy arrived too late for the writer. Its journal may already cover it.
    if (state === 'covered') observer.emit(merged);
    if (state === 'new input') observer.emit(intervention());
    const requested = {
      ...landing,
      ...(state === 'other pull' ? { pullRequest: 8 } : {}),
      ...(state === 'other commit' ? { commit: 'c'.repeat(40) } : {}),
    };
    const next = collect({ ...options, waitMs: 2000, requested });
    release.resolve();
    assert.equal((await writer).appended, 1);
    const result = await next;
    assert.equal(result.status, 'collected');
    assert.equal(result.reused !== undefined, state === 'covered');
    if (state === 'covered') {
      assert.equal(result.duplicates, 1);
      assert.deepEqual(result.reused?.lines, await Array.fromAsync(options.destination.lines()));
    }
    assert.equal(result.appended, state === 'new input' ? 1 : 0);
    assert.equal((await readJournal(options.destination)).entries.length, 1 + result.appended);
  });
}

test('a live writer stays exclusive through the wait limit; only its project waits', async (t) => {
  const { options, folder } = fixture(t);
  const held = acquireLock(folder, { retired: join(folder, 'retired-locks'), project });
  assert.equal(held.status, 'acquired');
  t.after(() => held.lease.release());
  const waitMs = 40;
  const start = performance.now();
  assert.equal((await collect({ ...options, waitMs })).status, 'busy');
  assert.ok(performance.now() - start >= waitMs);
  held.lease.guard();
  const timers = t.mock.method(globalThis, 'setTimeout');
  assert.equal((await collect({ ...options, project: sha256('other'), waitMs })).status, 'busy');
  assert.equal((await collect(options)).status, 'busy');
  assert.equal(timers.mock.callCount(), 0);
});

test('a dead holder of the same project is retired without waiting', async (t) => {
  const { options, folder } = fixture(t);
  const lock = join(folder, 'collector.lock');
  mkdirSync(lock);
  const owner = {
    project,
    pid: 2147483646,
    startedAt: new Date().toISOString(),
    token: 'f'.repeat(32),
  };
  writeFileSync(join(lock, 'owner.json'), JSON.stringify(owner));
  const timers = t.mock.method(globalThis, 'setTimeout');
  const result = await collect({ ...options, waitMs: 1000 });
  assert.equal(result.status, 'collected');
  assert.equal(result.recovered, true);
  assert.equal(timers.mock.callCount(), 0);
});
