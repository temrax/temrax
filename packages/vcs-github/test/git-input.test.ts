// G1: an input that Git no longer reads leaves the answer to its exit code. Any other error fails the call.
import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalGitFailure, mergeTree } from '../src/git.ts';
import { brokenInput } from '../../verify/test/support/broken-input.ts';
import { records } from './support/world.ts';

test('an input that Git no longer reads leaves the answer to the exit code, any other error does not', async (t) => {
  const { local, base, head, clash, merged } = records(t);
  const input = brokenInput(t);
  // Once with a Git that ends with 0 and once with one that ends with 1.
  const ways: readonly (readonly [() => Promise<unknown>, unknown])[] = [
    [() => mergeTree(local, base, head), { tree: merged }],
    [() => mergeTree(local, base, clash), { conflict: true }],
  ];
  for (const [call, expected] of ways) {
    for (const name of ['EPIPE', 'ENOTCONN']) {
      input.name(name);
      assert.deepEqual(await call(), expected, name);
    }
    input.name('ECONNRESET');
    await assert.rejects(call, LocalGitFailure);
  }
  await input.ended();
});
