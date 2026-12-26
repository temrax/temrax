// The part of QA plan row I4 that no other test asserts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { adapter, landingAnswer, ok, platform, records } from './support/world.ts';

test('row I4: a rate-limited confirmation read is the last one, with no pause after it', async (t) => {
  const { local, git, fork: base, head } = records(t);
  const tree = git(['rev-parse', head + '^{tree}']);
  const limited = '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}';
  let reads = 0;
  const github = platform({
    read: () => assert.fail('unexpected queue read'),
    landing: () => ok(++reads === 1 ? JSON.stringify(landingAnswer(base, head)) : limited),
    advance: () => ok('{"data":{"updateRefs":{"clientMutationId":null}}}'),
  });
  const waits: number[] = [];
  const pause = async (wait: number) => waits.push(wait);
  const vcs = adapter(github.runner, local, undefined, { pause });
  await assert.rejects(vcs.fastForward!({ id: 7, base, head, tree }), {
    name: 'PlatformUnavailable',
    failure: 'rate_limit',
    afterWrite: true,
  });
  assert.equal(github.advances().length, 1);
  assert.equal(reads, 2);
  assert.deepEqual(waits, []);
});
