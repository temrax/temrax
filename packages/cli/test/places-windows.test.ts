import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inspect, syntheticHome } from '../../supervisor/test/support/work-root.ts';
import { createPrivateFolder } from '../src/places.ts';

test(
  'Windows first use creates private state owned by the user even in an elevated terminal',
  {
    skip: process.platform !== 'win32',
  },
  (t) => {
    const { root } = syntheticHome(t);
    const state = dirname(root);
    createPrivateFolder(state, process.platform, process.env);
    const { owned, shared } = inspect(state);
    assert.ok(owned, 'the user must own the state directory');
    assert.equal(shared, false);
  },
);

test(
  'Windows keeps an existing directory unchanged when creating a nested first-use folder',
  {
    skip: process.platform !== 'win32',
  },
  (t) => {
    const { root } = syntheticHome(t);
    const state = dirname(root);
    const settings = dirname(state);
    mkdirSync(settings);
    const before = inspect(settings).permissions;
    const folder = join(state, 'session-marks');
    createPrivateFolder(folder, process.platform, process.env);
    for (const path of [state, folder]) {
      const { owned, shared } = inspect(path);
      assert.ok(owned, 'the user must own every new directory');
      assert.equal(shared, false);
    }
    createPrivateFolder(settings, process.platform, process.env);
    assert.ok(inspect(settings).permissions === before, 'the existing permissions changed');
  },
);
