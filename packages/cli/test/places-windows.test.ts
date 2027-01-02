import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { HelperFailure } from '@temrax/supervisor/execution';
import { disposableFolder, processElevation } from '@temrax/supervisor/host';
import { inspect, share, syntheticHome } from '../../supervisor/test/support/work-root.ts';
import { createPrivateFolder } from '../src/places.ts';

test(
  'Windows refuses a state folder owned by Administrators without taking it back',
  { skip: process.platform !== 'win32' },
  (t) => {
    if (processElevation() !== 'elevated')
      return t.skip('Setting another owner requires an elevated Windows test account');
    const { root } = syntheticHome(t);
    const state = dirname(root);
    createPrivateFolder(state, process.platform, process.env);
    execFileSync(
      join(process.env.SystemRoot!, 'System32', 'icacls.exe'),
      [state, '/setowner', '*S-1-5-32-544'],
      { windowsHide: true },
    );
    const before = inspect(state);
    assert.equal(before.owned, false);
    assert.throws(
      () => disposableFolder('temrax-merge', dirname(dirname(state))),
      (error) => error instanceof HelperFailure && error.record.cause.call === 'owner-check',
    );
    assert.equal(inspect(state).permissions, before.permissions);
    assert.deepEqual(readdirSync(state), []);
  },
);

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

test(
  'two Windows first starts and a retry share only finished private folders',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { root } = syntheticHome(t);
    const state = dirname(root);
    const home = dirname(dirname(state));
    const unchanged = share(home);
    const places = new URL('../src/places.ts', import.meta.url).href;
    const disposable = new URL('../../supervisor/src/disposable.ts', import.meta.url).href;
    const program = `
    import {createPrivateFolder} from ${JSON.stringify(places)};
    import {disposableFolder} from ${JSON.stringify(disposable)};
    import {rmdirSync} from 'node:fs';
    import {join} from 'node:path';
    const home=process.env.USERPROFILE;
    if (process.argv[1]==='mark') createPrivateFolder(join(home,'.temrax','state','session-marks'),'win32',process.env);
    rmdirSync(disposableFolder('temrax-merge',home));
  `;
    const start = (role: string) =>
      promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, role], {
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: home,
          HOME: home,
          LOCALAPPDATA: home,
          TEMRAX_HELPER_STORE: join(home, 'helpers'),
        },
      });
    const results = await Promise.allSettled([start('mark'), start('work')]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    await start('retry');
    for (const folder of [dirname(state), state, root, join(state, 'session-marks')]) {
      const { owned, shared } = inspect(folder);
      assert.ok(owned && !shared);
    }
    assert.deepEqual(
      readdirSync(home).filter((name) => name.startsWith('.temrax')),
      ['.temrax'],
    );
    assert.deepEqual(readdirSync(state).sort(), ['session-marks', 'tmp']);
    unchanged();
  },
);

// Simulate a second writer just before Windows checks and publishes the staging folder.
function duringPublication(t: test.TestContext, change: (staged: string) => void) {
  const execFileSyncOriginal = execFileSync;
  const mock = t.mock.method(
    childProcess,
    'execFileSync',
    (file: string, args: string[], opts: object) => {
      if (args[5] === 'publish') change(args[3]!);
      return execFileSyncOriginal(file, args, opts);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test(
  'Windows stops if the staging directory changes between permission steps',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { root } = syntheticHome(t);
    const settings = dirname(dirname(root));
    const original = execFileSync;
    let replacement = '';
    let before = '';
    const mock = t.mock.method(
      childProcess,
      'execFileSync',
      (file: string, args: string[], options: object) => {
        const result = original(file, args, options);
        if (args[1] === '/reset' && !replacement) {
          replacement = args[0]!;
          renameSync(replacement, replacement + '-moved');
          mkdirSync(replacement);
          before = inspect(replacement).permissions;
        }
        return result;
      },
    );
    syncBuiltinESMExports();
    try {
      assert.throws(
        () => createPrivateFolder(settings, process.platform, process.env),
        /redirected-slot/u,
      );
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(settings), false);
    assert.equal(inspect(replacement).permissions, before);
  },
);

test(
  'publishing a Windows folder never replaces a competing file',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { root } = syntheticHome(t);
    const settings = dirname(dirname(root));
    duringPublication(t, () => writeFileSync(settings, 'existing', { flag: 'wx' }));
    assert.throws(
      () => createPrivateFolder(settings, process.platform, process.env),
      HelperFailure,
    );
    assert.equal(readFileSync(settings, 'utf8'), 'existing');
    assert.deepEqual(
      readdirSync(dirname(settings)).filter((name) => name.startsWith('.temrax')),
      ['.temrax'],
    );
  },
);

test(
  'Windows leaves a filled staging folder unpublished and intact',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { root } = syntheticHome(t);
    const settings = dirname(dirname(root));
    let entry = '';
    duringPublication(t, (staged) => {
      entry = join(staged, 'unexpected');
      writeFileSync(entry, 'keep');
    });
    assert.throws(
      () => createPrivateFolder(settings, process.platform, process.env),
      HelperFailure,
    );
    assert.equal(existsSync(settings), false);
    assert.equal(readFileSync(entry, 'utf8'), 'keep');
  },
);

test(
  'a competing writable Windows folder is refused without replacing or repairing it',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { root } = syntheticHome(t);
    const state = dirname(root);
    const settings = dirname(state);
    createPrivateFolder(settings, process.platform, process.env);
    let unchanged: (() => void) | undefined;
    duringPublication(t, (from) => {
      const { owned, shared } = inspect(from);
      assert.ok(owned && !shared);
      mkdirSync(state);
      unchanged = share(state);
    });
    assert.throws(
      () => createPrivateFolder(state, process.platform, process.env),
      (error) => error instanceof HelperFailure && error.record.cause.call === 'owner-check',
    );
    assert.ok(unchanged);
    unchanged();
    assert.deepEqual(readdirSync(settings), ['state']);
  },
);
