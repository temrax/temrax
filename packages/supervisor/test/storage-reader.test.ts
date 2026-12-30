import { freshHelperStore } from './support/helper-store.ts';
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import fs, { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker, type MessagePort } from 'node:worker_threads';
import { checkedHelper, provisionHelper, type HelperBuilder } from '../src/artifact.ts';
import { HelperFailure } from '../src/helper.ts';
import { posixBuilder } from '../src/posix/compiler.ts';
import {
  checkOwnedFolder,
  createOwnedFolder,
  currentUser,
  systemRoot,
} from '../src/windows/folders.ts';
import {
  withFolderChecks,
  storageCheck,
  startStorageReader,
} from '../src/windows/storage-reader.ts';
import { provision, windowsBuilder } from '../src/windows/provision.ts';

const windows = process.platform === 'win32';
const acl = (folder: string, ...args: string[]) =>
  execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [folder, ...args], {
    windowsHide: true,
    stdio: 'ignore',
  });

test('the same helper bytes cannot authorize a newly writable version folder', (t) => {
  freshHelperStore(t);
  const { ownFolder, checkFolder, createFolder } = windows ? windowsBuilder : posixBuilder;
  const builder: HelperBuilder = {
    ownFolder,
    checkFolder,
    createFolder,
    variant: 'sample-x64',
    executable: 'sample.bin',
    identity: () => 'sample',
    build(folder) {
      const path = join(folder, 'sample.bin');
      writeFileSync(path, 'known bytes');
      return path;
    },
    verify() {},
  };
  const helper = provisionHelper(builder);
  const folder = dirname(helper.path);
  assert.equal(checkedHelper(helper, builder), helper.path);
  if (windows) acl(folder, '/grant', '*S-1-1-0:(W)');
  else chmodSync(folder, 0o770);
  try {
    assert.throws(
      () => checkedHelper(helper, builder),
      (error) =>
        windows
          ? error instanceof HelperFailure && error.record.cause.call === 'owner-check'
          : error instanceof Error && error.message === 'artifact-unavailable',
    );
  } finally {
    if (windows) acl(folder, '/remove:g', '*S-1-1-0');
    else chmodSync(folder, 0o700);
  }
  assert.equal(checkedHelper(helper, builder), helper.path);
});

const onlyWindows = { skip: !windows };
const refused = (call: string) => (error: unknown) =>
  error instanceof HelperFailure && error.record.cause.call === call;

test(
  'the reader checks current grants and rejects redirected folders in the same command',
  onlyWindows,
  async (t) => {
    const store = freshHelperStore(t);
    const path = join(store, 'private ä 中 (1)');
    const moved = join(store, 'moved');
    await withFolderChecks(async () => {
      assert.equal(storageCheck(store, 'check', systemRoot()), undefined);
      const artifact = provision();
      createOwnedFolder(path);
      assert.equal(storageCheck(path, 'owner', systemRoot()), true);
      checkOwnedFolder(path);
      acl(path, '/grant', '*S-1-1-0:(OI)(CI)(IO)(W)');
      assert.throws(() => checkOwnedFolder(path), refused('owner-check'));
      acl(path, '/remove:g', '*S-1-1-0');
      acl(path, '/grant', '*S-1-1-0:(RX)');
      checkOwnedFolder(path);
      renameSync(path, moved);
      symlinkSync(moved, path, 'junction');
      assert.throws(() => checkOwnedFolder(path), /redirected-slot/);
      assert.equal(storageCheck(path, 'check', systemRoot()), false);
      unlinkSync(path);
      renameSync(moved, path);
      checkOwnedFolder(path);
      assert.equal(checkedHelper(artifact, windowsBuilder), artifact.path);
      const script = join(dirname(artifact.path), 'keeper.py');
      writeFileSync(script, 'changed');
      assert.throws(() => checkedHelper(artifact, windowsBuilder), /artifact-unavailable/);
    });
    assert.equal(storageCheck(store, 'check', systemRoot()), undefined);
  },
);

test('a writable store cannot bootstrap the reader', onlyWindows, async (t) => {
  const store = freshHelperStore(t);
  provision();
  await withFolderChecks(async () => {
    acl(store, '/grant', '*S-1-1-0:(W)');
    try {
      assert.throws(() => provision(), refused('owner-check'));
      assert.equal(storageCheck(store, 'check', systemRoot()), undefined);
    } finally {
      acl(store, '/remove:g', '*S-1-1-0');
    }
    provision();
    assert.equal(storageCheck(store, 'check', systemRoot()), true);
  });
});

test(
  'a lost checker cannot grant access or silently restart on a later request',
  onlyWindows,
  async (t) => {
    const store = freshHelperStore(t);
    await withFolderChecks(async () => {
      const missing = join(store, 'absent.exe');
      startStorageReader(missing, systemRoot(), currentUser(systemRoot()));
      assert.throws(() => checkOwnedFolder(store), refused('storage-reader'));
      assert.throws(() => checkOwnedFolder(store), refused('storage-reader'));
    });
    checkOwnedFolder(store);
  },
);

test(
  'a reply for another request retires the reader until this command ends',
  onlyWindows,
  async (t) => {
    const store = freshHelperStore(t);
    await withFolderChecks(async () => {
      provision();
      checkOwnedFolder(store);
      const post = Worker.prototype.postMessage;
      // Let the real checker answer the line it received, but expect a different request.
      const changed = t.mock.method(
        Worker.prototype,
        'postMessage',
        function (this: Worker, request: { number: number }, ports: MessagePort[]) {
          return post.call(this, { ...request, number: request.number + 1 }, ports);
        },
        { times: 1 },
      );
      assert.throws(() => checkOwnedFolder(store), refused('storage-reader'));
      changed.mock.restore();
      assert.throws(() => checkOwnedFolder(store), refused('storage-reader'));
    });
    await withFolderChecks(async () => {
      provision();
      checkOwnedFolder(store);
    });
  },
);

test(
  'Windows checks the three helper folders in one bootstrap call and none with a reader',
  onlyWindows,
  async (t) => {
    const store = freshHelperStore(t);
    const artifact = provision();
    const version = dirname(artifact.path);
    const variant = dirname(version);
    const check = () => checkedHelper(artifact, windowsBuilder);
    const calls = t.mock.method(childProcess, 'execFileSync');
    syncBuiltinESMExports();
    const scripts = () =>
      calls.mock.calls.filter(({ arguments: [file] }) =>
        String(file).toLowerCase().endsWith('\\cscript.exe'),
      ).length;
    try {
      assert.equal(check(), artifact.path);
      assert.equal(scripts(), 1);
      for (const folder of [store, variant, version]) {
        acl(folder, '/grant', '*S-1-1-0:(W)');
        try {
          assert.throws(check, refused('owner-check'));
        } finally {
          acl(folder, '/remove:g', '*S-1-1-0');
        }
        assert.equal(check(), artifact.path);
      }

      await withFolderChecks(async () => {
        provision();
        const before = scripts();
        assert.equal(check(), artifact.path);
        acl(version, '/grant', '*S-1-1-0:(W)');
        try {
          assert.throws(check, refused('owner-check'));
        } finally {
          acl(version, '/remove:g', '*S-1-1-0');
        }
        assert.equal(check(), artifact.path);
        assert.equal(scripts(), before);
      });

      const moved = join(variant, 'moved-version');
      renameSync(version, moved);
      symlinkSync(moved, version, 'junction');
      assert.throws(check, /artifact-unavailable/);
      unlinkSync(version);
      renameSync(moved, version);
      assert.equal(check(), artifact.path);
    } finally {
      calls.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

test('a partial Windows folder answer cannot authorize a helper', onlyWindows, (t) => {
  freshHelperStore(t);
  const artifact = provision();
  const check = () => checkedHelper(artifact, windowsBuilder);
  const partial = t.mock.method(childProcess, 'execFileSync', () => 'checked 2\r\n');
  syncBuiltinESMExports();
  try {
    assert.throws(check, refused('owner-check'));
  } finally {
    partial.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(check(), artifact.path);
});

test('Windows folder check succeeds in WScript batch mode (//B)', onlyWindows, (t) => {
  freshHelperStore(t);
  const artifact = provision();
  const check = () => checkedHelper(artifact, windowsBuilder);
  const original = childProcess.execFileSync;
  let seen = '';
  const batch = t.mock.method(
    childProcess,
    'execFileSync',
    function (
      this: unknown,
      file: string,
      args?: readonly string[],
      options?: Parameters<typeof childProcess.execFileSync>[2],
    ) {
      if (basename(String(file)).toLowerCase() === 'cscript.exe' && Array.isArray(args)) {
        const out = original.call(this, file, ['//B', ...args], options);
        seen = String(out);
        return out;
      }
      return original.call(this, file, args, options);
    },
  );
  syncBuiltinESMExports();
  try {
    assert.equal(check(), artifact.path);
    assert.equal(seen, 'checked 3\r\n');
  } finally {
    batch.mock.restore();
    syncBuiltinESMExports();
  }
});

test(
  'Windows folder check refuses when check-storage.js does not match its pinned digest',
  onlyWindows,
  (t) => {
    freshHelperStore(t);
    const artifact = provision();
    const check = () => checkedHelper(artifact, windowsBuilder);
    const scriptPath = fileURLToPath(import.meta.resolve('#windows-storage'));
    const originalRead = fs.readFileSync;
    const originalExec = childProcess.execFileSync;
    let cscriptCalls = 0;
    const readMock = t.mock.method(
      fs,
      'readFileSync',
      function (this: unknown, target: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) {
        if (String(target) === scriptPath) return Buffer.from('tampered check-storage.js\n');
        return (originalRead as (...a: unknown[]) => unknown).apply(this, [target, ...rest]);
      },
    );
    const execMock = t.mock.method(
      childProcess,
      'execFileSync',
      function (this: unknown, file: string, ...rest: unknown[]) {
        if (basename(String(file)).toLowerCase() === 'cscript.exe') cscriptCalls += 1;
        return (originalExec as (...a: unknown[]) => unknown).apply(this, [file, ...rest]);
      },
    );
    syncBuiltinESMExports();
    try {
      assert.throws(
        check,
        (error) =>
          error instanceof HelperFailure &&
          error.record.cause.call === 'owner-check' &&
          error.record.cause.detail === 'storage-check-changed',
      );
      assert.equal(cscriptCalls, 0);
    } finally {
      execMock.mock.restore();
      readMock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(check(), artifact.path);
  },
);
