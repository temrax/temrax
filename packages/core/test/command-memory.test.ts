import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { dropLive, inCommand, once, whileChanging, type AnswerKind } from '../src/index.ts';

/** A question that answers how often it was read. */
function counted(kind: AnswerKind, key: readonly unknown[] = ['question']) {
  let reads = 0;
  return () =>
    once(
      kind,
      key,
      async () => ++reads,
      () => true,
    );
}

test('one command reads the same question once', async () => {
  const ask = counted('lasting');
  await inCommand(async () => {
    assert.deepEqual(await Promise.all([ask(), ask()]), [1, 1]);
    assert.equal(await ask(), 1);
  });
});

test('another key is another question', async () => {
  const keys = [
    ['git', 'folder', { PATH: 'a' }, ['x'], 'in'],
    ['other', 'folder', { PATH: 'a' }, ['x'], 'in'],
    ['git', 'other', { PATH: 'a' }, ['x'], 'in'],
    ['git', 'folder', { PATH: 'b' }, ['x'], 'in'],
    ['git', 'folder', { PATH: 'a' }, ['y'], 'in'],
    ['git', 'folder', { PATH: 'a' }, ['x'], 'other'],
  ];
  let reads = 0;
  const ask = (key: readonly unknown[]) =>
    once(
      'lasting',
      key,
      () => ++reads,
      () => true,
    );
  await inCommand(async () => {
    assert.deepEqual(keys.map(ask), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(keys.map(ask), [1, 2, 3, 4, 5, 6]);
  });
});

test('without a command every question is read', async () => {
  const ask = counted('lasting');
  assert.deepEqual([await ask(), await ask()], [1, 2]);
});

test('commands after, beside and inside each other keep their answers apart', async () => {
  const ask = counted('lasting');
  const command = () =>
    inCommand(async () => {
      const first = await ask();
      await turn();
      assert.equal(await ask(), first);
      return first;
    });
  assert.equal(await command(), 1);
  assert.deepEqual((await Promise.all([command(), command()])).sort(), [2, 3]);
  await inCommand(async () => {
    assert.equal(await ask(), 4);
    assert.equal(await command(), 5);
    assert.equal(await ask(), 4);
  });
});

test('work left behind by a command, or by a failed one, asks anew', async () => {
  const ask = counted('lasting');
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  let late: Promise<number[]> | undefined;
  await assert.rejects(
    inCommand(async () => {
      await ask();
      late = ended.then(async () => [await ask(), await ask()]);
      throw new Error('stopped');
    }),
    /stopped/u,
  );
  end();
  assert.deepEqual(await late, [2, 3]);
});

test('a failure and an answer that finds nothing are never kept', async () => {
  let reads = 0;
  const isFound = (answer: number) => answer > 2;
  await inCommand(async () => {
    const ask = () =>
      once(
        'lasting',
        ['async'],
        async () => {
          reads += 1;
          if (reads === 1) throw new Error('failed');
          return reads;
        },
        isFound,
      );
    await assert.rejects(ask(), /failed/u);
    assert.deepEqual([await ask(), await ask(), await ask()], [2, 3, 3]);
    reads = 0;
    const askNow = () =>
      once(
        'lasting',
        ['sync'],
        () => {
          reads += 1;
          if (reads === 1) throw new Error('failed');
          return reads;
        },
        isFound,
      );
    assert.throws(askNow, /failed/u);
    assert.deepEqual([askNow(), askNow(), askNow()], [2, 3, 3]);
  });
});

test('dropLive ends live answers and leaves lasting ones', async () => {
  const live = counted('live');
  const lasting = counted('lasting');
  await inCommand(async () => {
    assert.deepEqual([await live(), await lasting(), await live()], [1, 1, 1]);
    dropLive();
    assert.deepEqual([await live(), await lasting()], [2, 1]);
  });
});

test('an answer still on its way when live answers end is not kept', async () => {
  const { promise: slow, resolve: arrive } = Promise.withResolvers<string>();
  const answers = [slow, Promise.resolve('new')];
  const ask = () =>
    once(
      'live',
      ['ref'],
      () => answers.shift()!,
      () => true,
    );
  await inCommand(async () => {
    const early = ask();
    dropLive();
    arrive('old');
    assert.equal(await early, 'old');
    assert.equal(await ask(), 'new');
    assert.equal(await ask(), 'new');
  });
});

test('live answers end before a change, after it, and after one that failed', async () => {
  const ask = counted('live');
  await inCommand(async () => {
    assert.equal(await ask(), 1);
    await whileChanging(async () => {
      assert.equal(await ask(), 2);
      assert.equal(await ask(), 2);
    });
    assert.equal(await ask(), 3);
    await assert.rejects(
      whileChanging(async () => {
        assert.equal(await ask(), 4);
        throw new Error('refused');
      }),
      /refused/u,
    );
    assert.equal(await ask(), 5);
  });
});
