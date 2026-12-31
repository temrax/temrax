import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { endsLiveAnswers, reading } from '../../core/test/support/live-answers.ts';
import { runNativeWork } from '../src/work/native.ts';

test('a client that works in the checkout ends the live answers before and after it', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-live-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  let started = 0;
  let before = 0;
  const ended = await endsLiveAnswers(async () => {
    before = reading();
    const command = { executable: process.execPath, cwd: folder, args: [], env: {}, input: '' };
    const work = runNativeWork(
      join(folder, 'client'),
      { ...command, deadline: Date.now() + 60_000 },
      () => undefined,
      () => undefined,
      {
        async start() {
          started = reading();
          throw new Error('invalid-command');
        },
        inspect: () => assert.fail('nothing was started'),
        cancel: () => assert.fail('nothing was started'),
      },
    );
    await work.catch(() => undefined);
    assert.equal(reading(), started + 1);
  });
  assert.equal(started, before + 1);
  assert.equal(ended, true);
});
