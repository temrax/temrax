import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withoutCheckoutPath } from '../src/checkout-path.ts';
import { posixBuilder } from '../src/posix/compiler.ts';

function checkout(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'host-tools-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'app');
  const nested = join(project, 'packages', 'one');
  const local = join(project, 'node_modules', '.bin');
  const tools = join(root, 'app-tools');
  for (const dir of [join(project, '.git'), nested, local, tools])
    mkdirSync(dir, { recursive: true });
  return { root, project, nested, local, tools };
}

test('host search keeps sibling tools in order and omits the entire enclosing checkout', (t) => {
  const { root, project, nested, local, tools } = checkout(t);
  const link = join(root, 'linked-bin');
  symlinkSync(local, link, process.platform === 'win32' ? 'junction' : 'dir');
  const path = [local, tools, link, nested, '.', '', project, root].join(delimiter);
  const original = { Path: path, LANG: 'C' };
  assert.deepEqual(withoutCheckoutPath(original, nested), {
    Path: [tools, root].join(delimiter),
    LANG: 'C',
  });
  assert.equal(original.Path, path);
  assert.equal(withoutCheckoutPath({ PATH: local }, project).PATH, devNull);
  assert.deepEqual(withoutCheckoutPath({}, project), {});
});

test(
  'both cc calls see host tools when started below the checkout',
  { skip: process.platform !== 'linux' },
  (t) => {
    const { nested, local, tools, root } = checkout(t);
    const cwd = process.cwd();
    const path = process.env.PATH;
    const calls: string[] = [];
    t.mock.method(
      childProcess,
      'spawnSync',
      (file: string, args: string[], options: childProcess.SpawnSyncOptions) => {
        assert.equal(file, 'cc');
        assert.equal(options.env?.PATH, tools);
        calls.push(args[0]!);
        return { status: 0, stderr: 'test compiler' };
      },
    );
    syncBuiltinESMExports();
    try {
      process.chdir(nested);
      process.env.PATH = [local, tools].join(delimiter);
      posixBuilder.identity();
      posixBuilder.build(root);
      assert.deepEqual(calls, ['-v', '-x']);
    } finally {
      process.chdir(cwd);
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);
