import assert from 'node:assert/strict';
import test from 'node:test';
import { endsLiveAnswers } from '../../core/test/support/live-answers.ts';
import { observation, usage, world } from './support/world.ts';

test('a journal in a Git ref ends the live answers when it is written, not when it is read', async (t) => {
  const stream = observation(world(t), { destination: 'git-ref' });
  assert.ok(stream.emit(usage()));
  assert.equal(await endsLiveAnswers(() => stream.collect()), true);
  assert.equal(await endsLiveAnswers(() => stream.destination.lines()), false);
});
