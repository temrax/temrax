// The part of QA plan row A11 that no other test asserts.
import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import test from 'node:test';
import { originDefault } from '../src/local-git.ts';
import { git, world } from './support/world.ts';

test('row A11: origin-default takes nothing but the folder from its caller and runs one symbolic-ref read', async (t) => {
  const root = world(t);
  git(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const children: ChildProcess[] = [];
  const starts = channel('child_process');
  const capture = (message: unknown) =>
    children.push((message as { process: ChildProcess }).process);
  starts.subscribe(capture);
  t.after(() => {
    starts.unsubscribe(capture);
  });
  assert.equal(originDefault.length, 1);
  assert.equal(await originDefault(root), 'refs/remotes/origin/develop');
  assert.equal(children.length, 1);
  const args = children[0]!.spawnargs.slice(1);
  while (args[0] === '-c') args.splice(0, 2);
  assert.deepEqual(args, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
});
