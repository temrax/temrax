// Git status in real clones is the oracle. Neither the expected bytes nor the commit identity
// come from the verifier. Both Git config files, hook and filter belong to this test.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { admitPlan } from '../src/index.ts';
import { isTreeIntact, isWorkingTreeClean } from '../src/git.ts';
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
  'exact text eol=lf filter=trip',
  '',
].join('\n');
const files = {
  '.gitattributes': attributes,
  'folder/.gitattributes': '*.win text eol=lf\n',
  'folder/nested.win': lf,
  'two n\u00e4mes.win': lf,
  mixed: 'one\r\ntwo\n',
  short: 'a\n',
  longer: 'three\nlines\nhere\n',
  'same.unix': lf,
  'file.plain': lf,
  'bytes.bin': lf,
  'bytes.raw': lf,
  'zero.auto': 'x\0\n',
  'alpha.auto': lf,
  unmarked: lf,
  'filtered.trip': lf,
  exact: lf,
};

async function fixture(t: TestContext, baseFiles: Record<string, string> = files) {
  const root = temporaryFolder(t, 'eol');
  const system = join(root, 'system');
  const global = join(root, 'global');
  const previous = new Map(
    ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME'].map(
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
  process.env.XDG_CONFIG_HOME = root;
  const world = await toyWorld(t, { baseFiles });
  const repository = join(root, 'checkout');
  const git = (args: string[], index?: string) =>
    execFileSync(gitExecutable, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_SYSTEM: system,
        GIT_CONFIG_GLOBAL: global,
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
    });
  const run = (...args: string[]) => git(['-C', repository, '-c', 'core.fsmonitor=false', ...args]);
  const path = (name: string) => join(repository, name);
  const read = (name: string) => readFileSync(path(name), 'utf8');
  const write = (name: string, data: string) => writeFileSync(path(name), data);
  function clone(...config: string[]) {
    git([
      'clone',
      '--quiet',
      '--no-local',
      ...config.flatMap((value) => ['--config', value]),
      world.toy.repository,
      repository,
    ]);
    assert.equal(run('status', '--porcelain'), '');
    assert.equal(run('rev-parse', 'HEAD').trim(), world.head);
  }
  const candidate = { repository, git: gitExecutable };
  // Rebuild the oracle's own index so a cached size never decides status.
  // Leave the candidate's real index (including any staged change) alone.
  function statusFromHead() {
    const index = join(root, 'oracle-index');
    git(['-C', repository, 'read-tree', 'HEAD'], index);
    return git(['-C', repository, 'status', '--porcelain'], index);
  }
  // Staged/untracked changes, outside attributes, drivers and non-EOL transforms
  // have fixed expectations. In particular never ask status to run test drivers.
  type Oracle = 'status' | 'fixed';
  async function check(expected = 'admitted', oracle: Oracle = 'status') {
    const status = oracle === 'status' ? statusFromHead() : null;
    const before = snapshot();
    const result = await admitPlan(world.admission({ candidate }));
    assert.deepEqual(snapshot(), before);
    if (status !== null)
      assert.equal(
        result.outcome === 'admitted',
        status === '',
        'Git status: ' + JSON.stringify(status),
      );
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
  async function twin(
    name: string,
    bytes: string,
    reason = 'dirty_tree_line_endings',
    oracle: Oracle = 'status',
  ) {
    const original = read(name);
    assert.notEqual(original, bytes);
    write(name, bytes);
    await check(reason, oracle);
    write(name, original);
    await check('admitted', oracle);
  }
  function snapshot() {
    const contents = new Map<string, Buffer>();
    function collect(folder: string) {
      for (const item of readdirSync(path(folder), { withFileTypes: true })) {
        if (item.name === '.git') continue;
        const name = join(folder, item.name);
        if (item.isDirectory()) collect(name);
        else contents.set(name, readFileSync(path(name)));
      }
    }
    collect('');
    collect('.git/info');
    for (const file of ['.git/config', '.git/index', '.git/HEAD'])
      contents.set(file, readFileSync(path(file)));
    const metadata = ['.git/config', '.git/index'].map((name) =>
      createHash('sha256')
        .update(readFileSync(path(name)))
        .digest('hex'),
    );
    return { contents, metadata, listing: readdirSync(path('.git'), { recursive: true }).sort() };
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
    candidate,
    head: world.head,
  };
}

test('a real autocrlf clone keeps the exact checkout of each committed path', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n');
  f.clone();
  assert.match(f.run('ls-files', '--eol', '--', 'unmarked'), /^i\/lf\s+w\/crlf/u);
  for (const [name, blob] of Object.entries(files)) {
    assert.equal(f.run('cat-file', 'blob', ':' + name), blob, name);
    const converted = [
      '.gitattributes',
      'folder/.gitattributes',
      'two n\u00e4mes.win',
      'short',
      'longer',
      'file.plain',
      'unmarked',
      'alpha.auto',
      'filtered.trip',
    ].includes(name);
    assert.equal(f.read(name), converted ? blob.replaceAll('\n', '\r\n') : blob, name);
  }
  await f.check();
  await f.twin('unmarked', lf, 'admitted');
  await f.twin('mixed', 'one\r\ntwo\r\n');
  await f.twin('unmarked', crlf + 'third\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\nsecond\r\n', 'admitted');
  for (const name of ['same.unix', 'folder/nested.win']) await f.twin(name, crlf, 'admitted');
  for (const name of ['bytes.bin', 'bytes.raw']) await f.twin(name, crlf);
  await f.twin('zero.auto', 'x\0\r\n');
  await f.twin('unmarked', 'first\r\nSECOND\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first \r\nsecond\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\rsecond\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\r\nsecond', 'dirty_tree');
  f.write('bytes.bin', crlf);
  f.write('unmarked', crlf + 'edit');
  await f.check('dirty_tree');
  f.write('unmarked', crlf);
  await f.check('dirty_tree_line_endings');
  f.write('bytes.bin', lf);
  await f.check();
  await f.twin('zero.auto', 'y\0\n', 'dirty_tree');
  f.write('extra', 'stray');
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', crlf);
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', lf);
  rmSync(f.path('extra'));
  await f.check();
  f.write('unmarked', 'staged\r\n');
  f.run('add', '--', 'unmarked');
  f.write('unmarked', crlf);
  assert.equal(f.run('cat-file', 'blob', ':unmarked'), 'staged\n');
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', crlf);
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', lf);
  f.run('restore', '--staged', '--', 'unmarked');
  await f.check();
});

test('system, global and local settings have Git precedence and external attributes cannot authorize a change', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n');
  f.clone();
  assert.equal(f.read('unmarked'), crlf);
  await f.check();
  writeFileSync(f.global, '[core]\n autocrlf = false\n eol = crlf\n');
  await f.check('dirty_tree_line_endings');
  writeFileSync(f.system, '[core]\n autocrlf = false\n');
  writeFileSync(f.global, '[core]\n autocrlf = true\n');
  await f.check();
  f.run('config', 'core.autocrlf', 'false');
  await f.check('dirty_tree_line_endings');
});

test('core.eol affects checkout only and live attributes cannot opt in', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = false\n eol = lf\n');
  writeFileSync(f.global, '[core]\n autocrlf = false\n eol = crlf\n');
  f.clone('core.autocrlf=false');
  assert.equal(f.read('file.plain'), crlf);
  assert.equal(f.read('alpha.auto'), crlf);
  assert.equal(f.read('unmarked'), lf);
  await f.check();
  await f.twin('unmarked', crlf);
  f.write('.git/info/attributes', 'unmarked text eol=crlf\n');
  assert.match(f.run('check-attr', 'eol', '--', 'unmarked'), /eol: crlf/u);
  await f.twin('unmarked', crlf, 'dirty_tree_line_endings', 'fixed');
  rmSync(f.path('.git/info/attributes'));
  const user = join(f.root, 'git', 'attributes');
  mkdirSync(join(f.root, 'git'));
  writeFileSync(user, '* text eol=crlf\n');
  assert.match(f.run('check-attr', 'eol', '--', 'unmarked'), /eol: crlf/u);
  await f.twin('unmarked', crlf, 'dirty_tree_line_endings', 'fixed');
  rmSync(user);
  const external = join(f.root, 'attrs');
  writeFileSync(external, 'unmarked text eol=crlf\n');
  f.run('config', '--file', f.global, 'core.attributesFile', external);
  await f.twin('unmarked', crlf, 'dirty_tree_line_endings', 'fixed');
  f.run('config', '--file', f.global, '--unset', 'core.attributesFile');
  f.run('config', '--file', f.global, 'core.eol', 'lf');
  await f.check();
  f.run('config', '--file', f.global, 'core.eol', 'crlf');
  f.run('config', 'core.eol', 'lf');
  await f.check();
  for (const name of ['file.plain', 'alpha.auto']) {
    rmSync(f.path(name));
    f.run('checkout-index', '--', name);
  }
  assert.equal(f.read('file.plain'), lf);
  await f.check();
});

test('repository true overrides global false in a real clone', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.global, '[core]\n autocrlf = false\n');
  f.clone('core.autocrlf=true');
  assert.equal(f.read('unmarked'), crlf);
  await f.check();
  f.run('config', 'core.autocrlf', 'false');
  await f.check('dirty_tree_line_endings');
  f.run('config', 'core.autocrlf', 'true');
  await f.check();
});

test('input keeps LF on checkout and normalizes CRLF at check-in', async (t) => {
  const f = await fixture(t);
  f.clone('core.autocrlf=input');
  assert.equal(f.read('unmarked'), lf);
  await f.check();
  await f.twin('unmarked', crlf, 'admitted');
});

test('nested check-in rules distinguish identical blobs', async (t) => {
  const f = await fixture(t, {
    '.gitattributes': '* text eol=lf\n',
    'sub/.gitattributes': '*.txt -text\n',
    'top.txt': lf,
    'sub/a.txt': lf,
  });
  f.clone('core.autocrlf=true');
  assert.equal(f.read('top.txt'), lf);
  assert.equal(f.read('sub/a.txt'), lf);
  assert.equal(f.run('cat-file', 'blob', ':sub/a.txt'), f.run('cat-file', 'blob', ':top.txt'));
  await f.check();
  await f.twin('top.txt', crlf, 'admitted');
  await f.twin('sub/a.txt', crlf);
});

test('committed ident expansion and encoding are not line-ending conversions', async (t) => {
  const wide = 'a\0\n\0';
  const f = await fixture(t, {
    '.gitattributes': '*.md ident\nwide working-tree-encoding=UTF-16LE\n',
    'id.md': '$Id$\n',
    wide,
  });
  f.clone('core.autocrlf=false');
  const expanded = f.read('id.md');
  assert.match(expanded, /^\$Id: [a-f0-9]+ \$\n$/u);
  assert.equal(f.read('wide'), wide);
  assert.equal(f.run('cat-file', 'blob', ':wide'), 'a\n');
  assert.equal(f.run('cat-file', 'blob', ':id.md'), '$Id$\n');
  f.write('wide', 'a\n');
  await f.check('dirty_tree', 'fixed');
  f.write('id.md', '$Id$\n');
  await f.check('admitted', 'fixed');
  await f.twin('wide', wide, 'dirty_tree', 'fixed');
});

test('a named driver and checkout hook run only in the positive control', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n');
  f.clone();
  const hooks = join(f.root, 'hooks');
  const templates = join(f.root, 'templates');
  mkdirSync(hooks);
  mkdirSync(join(templates, 'hooks'), { recursive: true });
  const marker = (name: string) => join(f.root, name).split(sep).join('/');
  const script = (name: string) => 'echo ran >> "' + marker(name) + '"';
  const program = (path: string, name: string) =>
    writeFileSync(path, '#!/bin/sh\n' + script(name) + '\n', { mode: 0o755 });
  program(join(hooks, 'post-checkout'), 'hook');
  mkdirSync(f.path('.git/hooks'), { recursive: true });
  program(f.path('.git/hooks/post-checkout'), 'project-hook');
  program(f.path('.git/hooks/post-index-change'), 'index-hook');
  program(join(templates, 'hooks', 'post-checkout'), 'template');
  program(join(f.root, 'monitor.sh'), 'monitor');
  for (const scope of [f.system, f.global]) {
    const config = (name: string, value: string) => f.run('config', '--file', scope, name, value);
    config('core.hooksPath', hooks);
    config('core.fsmonitor', marker('monitor.sh'));
    config('init.templateDir', templates);
    for (const direction of ['clean', 'smudge'])
      config('filter.trip.' + direction, script(direction) + '; cat');
    config('filter.trip.process', script('process') + '; exit 1');
    config('filter.trip.required', 'true');
  }
  const quiet = () => {
    for (const name of [
      'project-hook',
      'index-hook',
      'hook',
      'template',
      'monitor',
      'clean',
      'smudge',
      'local',
      'process',
    ])
      assert.equal(existsSync(marker(name)), false, name);
  };
  quiet();
  await f.check('admitted', 'fixed');
  assert.equal(await isTreeIntact(f.candidate, f.head), true);
  quiet();
  await f.twin('filtered.trip', 'first\nsecond\r\n', 'admitted', 'fixed');
  quiet();
  f.run('config', 'filter.trip.smudge', script('local') + '; cat');
  assert.equal(await isWorkingTreeClean(f.candidate, f.head), true);
  await f.check('unsafe_git_configuration', 'fixed');
  quiet();
  // Positive control with the test's own clean and smudge filters and hook.
  for (const scope of [f.system, f.global])
    f.run('config', '--file', scope, '--unset', 'filter.trip.process');
  rmSync(f.path('filtered.trip'));
  f.run('checkout', '--', 'filtered.trip');
  f.run('hash-object', '--path=filtered.trip', 'filtered.trip');
  for (const name of ['clean', 'hook', 'local'])
    assert.ok(readFileSync(marker(name), 'utf8').includes('ran'));
});

test('legacy crlf attributes retain the checkout rules of the commit', async (t) => {
  const f = await fixture(t, { '.gitattributes': 'off -crlf\nin crlf=input\n', off: lf, in: lf });
  f.clone('core.autocrlf=true');
  for (const name of ['off', 'in']) {
    assert.equal(f.run('cat-file', 'blob', ':' + name), lf);
    assert.equal(f.read(name), lf);
    assert.match(f.run('ls-files', '--eol', '--', name), /^i\/lf\s+w\/lf/u);
  }
  await f.check();
  await f.twin('off', crlf);
  await f.twin('in', crlf, 'admitted');
});
test('legacy crlf enables the configured checkout EOL even with autocrlf disabled', async (t) => {
  const f = await fixture(t, { '.gitattributes': 'on crlf\n', on: lf });
  f.clone('core.autocrlf=false', 'core.eol=crlf');
  assert.equal(f.run('cat-file', 'blob', ':on'), lf);
  assert.match(f.run('ls-files', '--eol', '--', 'on'), /^i\/lf\s+w\/crlf/u);
  assert.equal(f.read('on'), crlf);
  await f.check();
  await f.twin('on', 'first\nsecond\r\n', 'admitted');
});

for (const mode of ['true', 'input', 'false']) {
  test('admission agrees with git status in a real autocrlf=' + mode + ' clone', async (t) => {
    const f = await fixture(t, {
      '.gitattributes': 'raw -text\nwin text eol=crlf\n',
      plain: lf,
      raw: lf,
      win: lf,
      binary: 'a\0\nb\n',
      existing: crlf,
    });
    f.clone('core.autocrlf=' + mode);
    assert.equal(f.run('cat-file', 'blob', ':existing'), crlf);
    assert.equal(f.read('plain'), mode === 'true' ? crlf : lf);
    const mixed = 'first\r\nsecond\n';
    const endings = 'dirty_tree_line_endings';
    const plain = mode === 'false' ? endings : 'admitted';
    const rows = [
      ['plain', lf, 'admitted'],
      ['plain', crlf, plain],
      ['plain', mixed, plain],
      ['plain', 'first\rsecond\n', 'dirty_tree'],
      ['plain', 'first\r\nSECOND\n', 'dirty_tree'],
      ['raw', mixed, endings],
      ['win', mixed, 'admitted'],
      ['binary', 'a\0\r\nb\n', endings],
      ['existing', crlf, 'admitted'],
      ['existing', mixed, endings],
      ['existing', lf, endings],
    ] as const;
    for (const [name, bytes, expected] of rows) {
      const before = f.read(name);
      f.write(name, bytes);
      await f.check(expected);
      f.write(name, before);
    }
  });
}

test('ignored worktree attributes cannot authorize an otherwise dirty rewrite', async (t) => {
  const f = await fixture(t, { '.gitignore': 'sub/.gitattributes\n', 'sub/a.txt': lf });
  f.clone('core.autocrlf=false');
  f.write('sub/.gitattributes', '*.txt text\n');
  assert.match(f.run('check-attr', 'text', '--', 'sub/a.txt'), /text: set/u);
  f.write('sub/a.txt', crlf);
  f.run('read-tree', 'HEAD');
  assert.equal(f.run('status', '--porcelain'), '');
  await f.check('dirty_tree_line_endings', 'fixed');
  f.write('sub/a.txt', lf);
  await f.check('admitted', 'fixed');
});

test('the committed blob must still hash to its recorded name', async (t) => {
  const world = await toyWorld(t, { baseFiles: { sample: lf } });
  const { toy } = world;
  assert.equal((await admitPlan(world.admission())).outcome, 'admitted');
  const original = toy.run('rev-parse', 'HEAD:sample');
  const edit = 'changed\n';
  const replacement = toy.feed(edit, 'hash-object', '-w', '--stdin');
  const loose = (id: string) =>
    join(toy.repository, '.git', 'objects', id.slice(0, 2), id.slice(2));
  rmSync(loose(original));
  writeFileSync(loose(original), readFileSync(loose(replacement)), { flag: 'wx' });
  assert.equal(toy.run('cat-file', 'blob', original), edit.trim());
  toy.write({ sample: edit });
  const result = await admitPlan(world.admission());
  assert.ok(result.outcome === 'refused' && result.reason === 'dirty_tree');
});
