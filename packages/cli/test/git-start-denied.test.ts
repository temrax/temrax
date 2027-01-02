import assert from 'node:assert/strict';
import child from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { windowsGitStartDenied } from '../src/mac-advice.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

test('a refusal to start Git differs from a Git exit or a missing program', () => {
  const denied = Object.assign(new Error(), { code: 'EPERM' });
  assert.ok(windowsGitStartDenied('win32', denied));
  assert.ok(!windowsGitStartDenied('linux', denied));
  assert.ok(!windowsGitStartDenied('win32', Object.assign(denied, { status: 128 })));
  assert.ok(!windowsGitStartDenied('win32', Object.assign(new Error(), { code: 'ENOENT' })));
});

test(
  'Windows init and agents tell a denied Git start from a real Git answer',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { host, root, lines } = makeHost(t);
    const repository = join(root, 'project');
    mkdirSync(repository);
    const before = process.cwd();
    const { execFileSync, spawnSync } = child;
    const agents = async () => {
      await run(['agents', '--json'], host);
      return JSON.parse(lines.at(-1)!).inEffect;
    };
    const init = async () => {
      assert.equal(await run(['init'], host), EXIT.refused);
      return JSON.parse(lines.at(-1)!).message;
    };
    try {
      process.chdir(repository);
      assert.match(await init(), /not a Git repository/u);
      git(repository, ['init', '--quiet', '--initial-branch', 'main']);
      git(repository, ['commit', '-qm', 'First', '--allow-empty']);
      const missing = await agents();
      assert.match(missing.cause, /no "origin" remote/u);
      assert.match(missing.next, /git remote add origin/u);
      for (const code of ['EPERM', 'EACCES']) {
        const error = Object.assign(new Error('start refused'), { code, status: null });
        child.execFileSync = new Proxy(execFileSync, {
          apply(fn, self, args) {
            if (args[1]?.includes('--show-toplevel')) throw error;
            return Reflect.apply(fn, self, args);
          },
        });
        child.spawnSync = new Proxy(spawnSync, {
          apply(fn, self, args) {
            if (args[1]?.includes('refs/remotes/origin/HEAD')) return { status: null, error };
            return Reflect.apply(fn, self, args);
          },
        });
        syncBuiltinESMExports();
        const stopped = await agents();
        assert.equal(stopped.code, missing.code);
        for (const text of [await init(), stopped.cause + ' ' + stopped.next]) {
          assert.match(
            text,
            /start Git.*sandbox.*same command outside.*permission for this command only/u,
          );
          assert.doesNotMatch(text, /not a Git repository|git remote|git init/u);
        }
        assert.equal(existsSync(join(repository, 'temrax.config.json')), false);
      }
    } finally {
      child.execFileSync = execFileSync;
      child.spawnSync = spawnSync;
      syncBuiltinESMExports();
      process.chdir(before);
    }
  },
);
