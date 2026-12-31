import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { endsLiveAnswers } from '../../core/test/support/live-answers.ts';
import { createLocalVcs } from '../src/local.ts';
import { fixture } from './fixture.ts';

test('a write to the local records ends the live answers, and a read does not', async (t) => {
  const { vcs, pair, root } = await fixture(t);
  assert.equal(await endsLiveAnswers(() => vcs.openDraft(pair)), true);
  assert.equal(await endsLiveAnswers(() => vcs.read(pair.id)), false);
  const create = (name: string, queue: boolean) => () =>
    createLocalVcs(join(root, name), { queue });
  assert.equal(await endsLiveAnswers(create('queue.git', true)), true);
  assert.equal(await endsLiveAnswers(create('plain.git', false)), false);
});
