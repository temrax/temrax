// G1: an input that Git no longer reads leaves the answer to its exit code. Any other error fails the call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit } from '../src/git-ref-destination.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { brokenInput } from '../../verify/test/support/broken-input.ts';

test('an input that Git no longer reads leaves the answer to the exit code, any other error does not', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'temrax-git-input-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (input: string, ...args: string[]) =>
    execFileSync(testGit, ['-C', repository, ...args], { input, encoding: 'utf8' }).trim();
  git('', 'init', '--quiet');
  const blob = git('example', 'hash-object', '-w', '--stdin');
  const missing = '0'.repeat(blob.length);
  const input = brokenInput(t);
  const ask = async (...args: string[]) => {
    const { code, stdout } = await runGit(repository, args);
    return [code, stdout.toString()];
  };
  // Once with a Git that ends with 0 and once with one that ends with 1.
  const ways: readonly (readonly [() => Promise<unknown>, unknown])[] = [
    [() => ask('cat-file', 'blob', blob), [0, 'example']],
    [() => ask('cat-file', '-e', missing), [1, '']],
  ];
  for (const [call, expected] of ways) {
    for (const name of ['EPIPE', 'ENOTCONN']) {
      input.name(name);
      assert.deepEqual(await call(), expected, name);
    }
    input.name('ECONNRESET');
    await assert.rejects(call, { code: 'ECONNRESET', message: 'invented' });
  }
  await input.ended();
});
