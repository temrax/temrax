// G1: an input that Git no longer reads leaves the answer to its exit code. Any other error fails the call.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runGit } from '../src/git.ts';
import { VerifyRefusal } from '../src/refusal.ts';
import { toyWorld } from './support/approved.ts';
import { brokenInput } from './support/broken-input.ts';

test('an input that Git no longer reads leaves the answer to the exit code, any other error does not', async (t) => {
  const { toy } = await toyWorld(t);
  const head = toy.run('rev-parse', 'HEAD');
  const input = brokenInput(t);
  const ask = async (...args: string[]) => {
    const { code, stdout } = await runGit(toy, args);
    return [code, stdout.toString()];
  };
  // Once with a Git that ends with 0 and once with one that ends with 1.
  const ways: readonly (readonly [() => Promise<unknown>, unknown])[] = [
    [() => ask('rev-parse', '--verify', head), [0, `${head}\n`]],
    [() => ask('rev-parse', '--verify', '--quiet', 'none'), [1, '']],
  ];
  for (const [call, expected] of ways) {
    for (const name of ['EPIPE', 'ENOTCONN']) {
      input.name(name);
      assert.deepEqual(await call(), expected, name);
    }
    input.name('ECONNRESET');
    await assert.rejects(
      call,
      (error) => error instanceof VerifyRefusal && error.code === 'git_failed',
    );
  }
  await input.ended();
});
