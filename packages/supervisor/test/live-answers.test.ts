import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { endsLiveAnswers, reading } from '../../core/test/support/live-answers.ts';
import { executionWith, isSupervised } from '../src/execution.ts';
import { temporary } from './support/temporary.ts';

test('a supervised command ends what the caller remembers of the project, before and after it', async (t) => {
  const slot = mkdtempSync(join(temporary(), 'temrax-live-'));
  t.after(() => rmSync(slot, { recursive: true, force: true }));
  let started = 0;
  const execute = executionWith(
    {
      async start() {
        started = reading();
        throw new Error('invalid-command');
      },
      inspect: () => assert.fail('nothing was started'),
      cancel: () => ({ state: 'launch-failed' }),
    },
    slot,
  );
  assert.ok(isSupervised(execute));
  let before = 0;
  const command = { executable: process.execPath, cwd: slot, args: [], env: {}, input: '' };
  assert.ok(
    await endsLiveAnswers(async () => {
      before = reading();
      await execute(command).catch(() => undefined);
      assert.equal(reading(), started + 1);
    }),
  );
  assert.equal(started, before + 1);
});
