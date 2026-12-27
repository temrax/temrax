import assert from 'node:assert/strict';
import child from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { commandTool } from '../src/commands/adapter.ts';
import { commandProfile } from '../src/commands/profile.ts';
import { resolvePythonEnvironment } from '../src/python-env.ts';
import { checkedBase } from '../src/verify-plan.ts';
import { git } from './support/gate-world.ts';
import { makeRepository } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

async function setup(t: TestContext, tool = 'python') {
  const { root, host } = makeHost(t);
  const repository = makeRepository(root, {
    '.gitignore': 'local-python/\n',
    'test_store.py': 'def test_store(): pass\n',
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'store',
              tool,
              args: ['-m', 'pytest', '--junitxml={reports}/results.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/results.xml' }],
            },
          ],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  });
  const candidate = { repository, git: gitPath() };
  const base = git(repository, ['rev-parse', 'HEAD']).trim();
  const configuration = await checkedBase(candidate, base);
  const home = join(root, 'tools');
  mkdirSync(home);
  const program = join(home, process.platform === 'win32' ? 'python.exe' : tool);
  writeFileSync(program, 'unused', { mode: 0o755 });
  const select = async (
    environment: Record<string, string> = {},
    platform: NodeJS.Platform = process.platform,
  ) => {
    const profile = await commandProfile({
      host: { ...host, platform, environment: { PATH: home, ...environment } },
      candidate,
      configuration,
      base,
      tools: new Map(),
      state: join(root, 'state'),
    });
    const spec = profile.tools.get(commandTool('store'));
    assert.ok(spec);
    return JSON.parse(spec.args[1]!).start;
  };
  return { root, candidate, base, select, home, program };
}

test('only a confirmed main checkout may select Python from PATH', async (t) => {
  const { select, program, root } = await setup(t);
  assert.equal(await select(), program);
  let answer: string | undefined;
  const original = child.execFileSync;
  t.mock.method(
    child,
    'execFileSync',
    new Proxy(original, {
      apply(target, self, args) {
        if (args[1]?.includes('--git-common-dir')) {
          if (answer === undefined) throw new Error('Git unavailable');
          return answer;
        }
        return Reflect.apply(target, self, args);
      },
    }),
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const dir = join(root, 'repository', '.git');
  for (const reply of [
    undefined,
    dir + '\n',
    'relative\nrelative\n',
    dir + '\n' + dir + '\nextra\n',
  ]) {
    answer = reply;
    await assert.rejects(select(), { code: 'missing_python', message: /Git.*worktree/u });
  }
  answer = dir + '\r\n' + dir + '\r\n';
  assert.equal(await select(), program);
});

test('a second interpreter-side config cannot override the checked project home', async (t) => {
  const { candidate, base, select, home } = await setup(t);
  const folder = join(candidate.repository, 'local-python');
  const bin = join(folder, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const program = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(program, 'unused', { mode: 0o755 });
  writeFileSync(join(folder, 'pyvenv.cfg'), 'home = ' + home + '\n');
  const env = { VIRTUAL_ENV: folder };
  const adapter = () => resolvePythonEnvironment(candidate, env, process.platform, { head: base });
  assert.equal(adapter().executable, program);
  assert.equal(await select(), program);
  writeFileSync(join(bin, 'pyvenv.cfg'), 'home = ' + candidate.repository + '\n');
  const expected = { code: 'python_env_unsafe_home', message: /second pyvenv\.cfg/u };
  assert.throws(adapter, expected);
  await assert.rejects(select(), expected);
});

test('an active external environment honors the selected Python name and never skips a bad entry', async (t) => {
  const { root, select, home, program } = await setup(t, 'python3');
  const folder = join(root, 'active');
  const bin = join(folder, 'bin');
  mkdirSync(bin, { recursive: true });
  const python3 = join(bin, 'python3');
  const python = join(bin, 'python');
  writeFileSync(join(folder, 'pyvenv.cfg'), 'home = ' + home + '\n');
  if (process.platform === 'win32') writeFileSync(python3, 'unused', { mode: 0o755 });
  else symlinkSync(program, python3);
  const env = { VIRTUAL_ENV: folder };
  assert.equal(await select({ ...env, TEMRAX_PYTHON: python3 }, 'linux'), python3);
  assert.equal(await select(env, 'linux'), python3);
  writeFileSync(python, 'unused', { mode: 0o755 });
  assert.equal(await select(env, 'linux'), python3);
  assert.equal(await select({ ...env, TEMRAX_PYTHON: python }, 'linux'), python);
  const other = join(root, 'incomplete');
  mkdirSync(join(other, 'bin', 'python3'), { recursive: true });
  writeFileSync(join(other, 'bin', 'python'), 'unused', { mode: 0o755 });
  await assert.rejects(select({ VIRTUAL_ENV: other }, 'linux'), { code: 'missing_python' });
});
