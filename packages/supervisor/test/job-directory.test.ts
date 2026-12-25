import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { prepareSlotDirectory } from '../src/host.ts';
import { privateTestFolder } from './support/helper-store.ts';
import { inspect, share } from './support/work-root.ts';

test('a new job directory belongs to the user and reuse preserves its permissions', (t) => {
  const root = privateTestFolder('temrax-job-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const slot = join(root, 'jobs', 'slot');
  prepareSlotDirectory(slot);
  const before = inspect(slot);
  assert.ok(before.owned && !before.shared);
  prepareSlotDirectory(slot);
  assert.deepEqual(inspect(slot), before);
  if (process.platform !== 'win32') return;

  const unchanged = share(slot);
  assert.throws(() => prepareSlotDirectory(slot), { name: 'HelperFailure' });
  unchanged();

  const existing = join(root, 'existing');
  mkdirSync(existing);
  const original = inspect(existing);
  if (!original.owned) {
    assert.throws(() => prepareSlotDirectory(existing), { name: 'HelperFailure' });
    assert.deepEqual(inspect(existing), original);
  }
  const redirect = join(root, 'redirect');
  symlinkSync(existing, redirect, 'junction');
  assert.throws(() => prepareSlotDirectory(redirect), /redirected-slot/u);
  assert.deepEqual(readdirSync(existing), []);
  assert.deepEqual(inspect(existing), original);
});
