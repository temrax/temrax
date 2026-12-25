// A Git that ends before it reads its input. The system tells it apart from a failure by the name of the
// error on that input, and macOS has a second name for it.
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGit as observerGit } from '../../observer/src/git-ref-destination.ts';
import { LocalGitFailure, mergeTree } from '../../vcs-github/src/git.ts';
import { runGit as verifyGit } from '../../verify/src/git.ts';
import { VerifyRefusal } from '../../verify/src/refusal.ts';
import { gitPath } from './support/world.ts';

test('an input that Git no longer reads leaves the answer to the exit code, any other error does not', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'temrax-git-input-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', repository, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  git(...identity, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Initial');
  const head = git('rev-parse', 'HEAD');
  const tree = git('rev-parse', 'HEAD^{tree}');
  // Two changes of one new file that do not fit together.
  const changed = (text: string) => {
    git('checkout', '--quiet', '--detach', head);
    writeFileSync(join(repository, 'a.txt'), text);
    git('add', 'a.txt');
    git(...identity, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Change');
    return git('rev-parse', 'HEAD');
  };
  const [left, right] = [changed('left\n'), changed('right\n')];

  const original = childProcess.execFile;
  const ends: Promise<unknown>[] = [];
  let name = '';
  childProcess.execFile = ((...args: Parameters<typeof original>) => {
    const child = original(...args);
    ends.push(once(child, 'close'));
    const error = Object.assign(new Error('invented'), { code: name });
    queueMicrotask(() => child.stdin?.emit('error', error));
    return child;
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });

  const target = { repository, git: gitPath() };
  const missing = '0'.repeat(head.length);
  // Each place once with a Git that ends with 0 and once with one that ends with 1.
  const calls: Readonly<Record<string, readonly [() => Promise<unknown>, unknown][]>> = {
    verify: [
      [async () => (await verifyGit(target, ['rev-parse', '--verify', head])).code, 0],
      [async () => (await verifyGit(target, ['rev-parse', '--verify', '--quiet', 'none'])).code, 1],
    ],
    'vcs-github': [
      [() => mergeTree(target, head, head), { tree }],
      [() => mergeTree(target, left, right), { conflict: true }],
    ],
    observer: [
      [async () => (await observerGit(repository, ['cat-file', '-e', head])).code, 0],
      [async () => (await observerGit(repository, ['cat-file', '-e', missing])).code, 1],
    ],
  };
  const failures: Readonly<Record<string, (error: unknown) => boolean>> = {
    verify: (error) => error instanceof VerifyRefusal && error.code === 'git_failed',
    'vcs-github': (error) => error instanceof LocalGitFailure,
    observer: (error) => error instanceof Error,
  };
  for (const [place, ways] of Object.entries(calls))
    for (const [call, expected] of ways) {
      for (name of ['EPIPE', 'ENOTCONN'])
        assert.deepEqual(await call(), expected, `${place} ${name}`);
      name = 'ECONNRESET';
      await assert.rejects(call, failures[place]!, `${place} ${name}`);
    }
  // A refused call does not wait for its Git, which still stands in the folder.
  await Promise.all(ends);
});
