// Real checkouts are the oracle. Neither the expected bytes nor the commit identity
// come from the verifier. Both Git config files, hook and filter belong to this test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { admitPlan } from '../src/index.ts';
import { isWorkingTreeClean } from '../src/git.ts';
import { toyWorld } from './support/approved.ts';
import { gitExecutable, temporaryFolder } from './support/world.ts';

const lf = 'first\nsecond\n';
const crlf = 'first\r\nsecond\r\n';
const attributes = [
  '*.win text eol=crlf',
  '*.unix text eol=lf',
  '*.plain text',
  '*.bin binary',
  '*.raw -text',
  '*.auto text=auto',
  '*.trip text eol=crlf filter=trip',
  '',
].join('\n');
const files = {
  '.gitattributes': attributes,
  'folder/.gitattributes': '*.win text eol=lf\n',
  'folder/nested.win': lf,
  'two names.win': lf,
  'same.unix': lf,
  'file.plain': lf,
  'bytes.bin': lf,
  'bytes.raw': lf,
  'zero.auto': 'x\0\n',
  'alpha.auto': lf,
  unmarked: lf,
  'filtered.trip': lf,
};

async function fixture(t: TestContext) {
  const root = temporaryFolder(t, 'eol');
  const system = join(root, 'system');
  const global = join(root, 'global');
  const previous = new Map(
    ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'].map(
      (key) => [key, process.env[key]] as const,
    ),
  );
  t.after(() => {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  process.env.GIT_CONFIG_GLOBAL = global;
  writeFileSync(system, '');
  writeFileSync(global, '');
  const world = await toyWorld(t, { baseFiles: files });
  const repository = join(root, 'checkout');
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_SYSTEM: system,
        GIT_CONFIG_GLOBAL: global,
      },
    });
  const run = (...args: string[]) => git('-C', repository, ...args);
  const path = (name: string) => join(repository, name);
  const read = (name: string) => readFileSync(path(name), 'utf8');
  const write = (name: string, data: string) => writeFileSync(path(name), data);
  function clone(...config: string[]) {
    git(
      'clone',
      '--quiet',
      '--no-local',
      ...config.flatMap((value) => ['--config', value]),
      world.toy.repository,
      repository,
    );
    assert.equal(run('status', '--porcelain'), '');
    assert.equal(run('rev-parse', 'HEAD').trim(), world.head);
  }
  const candidate = { repository, git: gitExecutable };
  async function check(expected = 'admitted') {
    const result = await admitPlan(world.admission({ candidate }));
    assert.equal(
      result.outcome === 'refused' ? result.reason : result.outcome,
      expected,
      JSON.stringify(result),
    );
    if (result.outcome === 'admitted') {
      assert.equal(result.binding.head, world.head);
      assert.equal(result.binding.tree, world.toy.run('rev-parse', 'HEAD^{tree}'));
    }
    assert.equal(run('rev-parse', 'HEAD').trim(), world.head);
  }
  async function twin(name: string, bytes: string, reason = 'dirty_tree_line_endings') {
    const original = read(name);
    assert.notEqual(original, bytes);
    write(name, bytes);
    await check(reason);
    write(name, original);
    await check();
  }
  function snapshot() {
    const paths = run('ls-files', '-z').split('\0').slice(0, -1);
    return [...paths, '.git/config', '.git/index'].map((name) => readFileSync(path(name)));
  }
  return {
    root,
    system,
    global,
    clone,
    check,
    run,
    read,
    write,
    twin,
    path,
    snapshot,
    candidate,
    head: world.head,
  };
}

test('a real autocrlf clone keeps the exact checkout of each committed path', async (t) => {
  const f = await fixture(t);
  f.clone('core.autocrlf=true');
  assert.match(f.run('ls-files', '--eol', '--', 'unmarked'), /^i\/lf\s+w\/crlf/u);
  for (const [name, blob] of Object.entries(files)) {
    assert.equal(f.run('cat-file', 'blob', ':' + name), blob, name);
    const converted = [
      '.gitattributes',
      'folder/.gitattributes',
      'two names.win',
      'file.plain',
      'unmarked',
      'alpha.auto',
      'filtered.trip',
    ].includes(name);
    assert.equal(f.read(name), converted ? blob.replaceAll('\n', '\r\n') : blob, name);
  }
  const before = f.snapshot();
  await f.check();
  assert.deepEqual(f.snapshot(), before);
  await f.twin('unmarked', 'first\nsecond\r\n');
  for (const name of ['same.unix', 'folder/nested.win', 'bytes.bin', 'bytes.raw'])
    await f.twin(name, crlf);
  await f.twin('zero.auto', 'x\0\r\n');
  await f.twin('unmarked', 'first\r\nSECOND\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first \r\nsecond\r\n', 'dirty_tree');
  await f.twin('zero.auto', 'y\0\n', 'dirty_tree');
  f.write('extra', 'stray');
  await f.check('dirty_tree');
  rmSync(f.path('extra'));
  await f.check();
  f.write('unmarked', 'staged\r\n');
  f.run('add', '--', 'unmarked');
  f.write('unmarked', crlf);
  assert.equal(f.run('cat-file', 'blob', ':unmarked'), 'staged\n');
  await f.check('dirty_tree');
  f.run('restore', '--staged', '--', 'unmarked');
  await f.check();
  assert.deepEqual(f.snapshot().slice(0, -1), before.slice(0, -1));
});

test('system, global and local settings have Git precedence and external attributes cannot authorize a change', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n');
  f.clone();
  assert.equal(f.read('unmarked'), crlf);
  await f.check();
  writeFileSync(f.global, '[core]\n autocrlf = false\n eol = crlf\n');
  await f.check('dirty_tree_line_endings');
  writeFileSync(f.global, '[core]\n autocrlf = true\n');
  await f.check();
  f.run('config', 'core.autocrlf', 'false');
  await f.check('dirty_tree_line_endings');
});

test('text follows core.eol while unmarked files, input and live attributes cannot opt in', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n eol = lf\n');
  writeFileSync(f.global, '[core]\n autocrlf = false\n eol = crlf\n');
  f.clone();
  assert.equal(f.read('file.plain'), crlf);
  assert.equal(f.read('unmarked'), lf);
  await f.check();
  await f.twin('unmarked', crlf);
  const external = join(f.root, 'attrs');
  writeFileSync(external, 'unmarked text eol=crlf\n');
  f.run('config', '--file', f.global, 'core.attributesFile', external);
  await f.twin('unmarked', crlf);
  f.run('config', 'core.eol', 'lf');
  await f.check('dirty_tree_line_endings');
  for (const name of ['file.plain', 'alpha.auto']) {
    rmSync(f.path(name));
    f.run('checkout-index', '--', name);
  }
  assert.equal(f.read('file.plain'), lf);
  await f.check();
  f.run('config', 'core.autocrlf', 'input');
  await f.check();
  await f.twin('file.plain', crlf);
});

test('a named driver and checkout hook run only in the positive control', async (t) => {
  const f = await fixture(t);
  f.clone('core.autocrlf=true');
  const hooks = join(f.root, 'hooks');
  mkdirSync(hooks);
  const marker = (name: string) => join(f.root, name).split(sep).join('/');
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\necho ran > "' + marker('hook') + '"\n', {
    mode: 0o755,
  });
  f.run('config', '--file', f.global, 'core.hooksPath', hooks);
  const command = 'echo ran >> "' + marker('filter') + '"; cat';
  for (const direction of ['clean', 'smudge'])
    f.run('config', '--file', f.global, 'filter.trip.' + direction, command);
  f.run('config', '--file', f.global, 'filter.trip.required', 'true');
  await f.check();
  await f.twin('filtered.trip', 'first\nsecond\r\n');
  f.run('config', 'filter.trip.smudge', command);
  assert.equal(await isWorkingTreeClean(f.candidate, f.head), true);
  await f.check('unsafe_git_configuration');
  assert.equal(existsSync(marker('hook')), false);
  assert.equal(existsSync(marker('filter')), false);
  rmSync(f.path('filtered.trip'));
  f.run('checkout', '--', 'filtered.trip');
  assert.equal(readFileSync(marker('hook'), 'utf8').trim(), 'ran');
  assert.ok(readFileSync(marker('filter'), 'utf8').includes('ran'));
});
