import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { branchGit } from '../src/commands/deliver-main.ts';
import { pushTransportEnvironment } from '../src/git-push.ts';

test('both branch and isolated pushes keep the host search path when the checkout is elsewhere', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'push-path-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'project');
  const bin = join(repository, 'node_modules', '.bin');
  const tools = join(root, 'tools');
  mkdirSync(bin, { recursive: true });
  mkdirSync(tools);
  const path = [bin, tools].join(delimiter);
  const transport = pushTransportEnvironment({ PATH: path }, 'ssh', repository);
  assert.equal(transport.PATH, tools);
  const before = process.env.PATH;
  let seen: string | undefined;
  t.mock.method(
    childProcess,
    'spawnSync',
    (_file: string, _args: string[], options: childProcess.SpawnSyncOptions) => {
      seen = Object.entries(options.env ?? {}).find(([key]) => key.toUpperCase() === 'PATH')?.[1];
      return { status: 0, stdout: '' };
    },
  );
  syncBuiltinESMExports();
  try {
    process.env.PATH = path;
    branchGit({ repository, git: process.execPath }, ['push', 'origin', 'topic']);
    assert.equal(seen, tools);
    assert.equal(process.env.PATH, path);
  } finally {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
