// Claim 11 at the Git boundary: the repository's own configuration cannot make Git start a program
// or move a path while a plan is checked, and a nested repository is never looked into.
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import test from 'node:test';
import { admitPlan, type Admission, untrustedConfigurationKeys } from '../src/index.ts';
import { toyWorld } from './support/approved.ts';
import { DOUBTFUL, HARMLESS } from './support/git-settings.ts';
import { temporaryFolder } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;
const forward = (path: string) => path.split(sep).join('/');

test('a clean filter in the repository configuration refuses before Git could run it', async (t) => {
  const world = await toyWorld(t);
  const outside = temporaryFolder(t, 'filter');
  const marker = join(outside, 'marker');
  const filter = join(outside, 'filter.sh');
  writeFileSync(filter, `#!/bin/sh\necho ran > "${forward(marker)}"\ncat\n`, { mode: 0o755 });
  world.toy.run('config', 'filter.toy.clean', forward(filter));
  writeFileSync(join(world.toy.repository, '.git', 'info', 'attributes'), '* filter=toy\n');
  const refused = await admitPlan(world.admission());
  assert.deepEqual(refused, {
    outcome: 'refused',
    reason: 'unsafe_git_configuration',
    keys: ['filter.toy.clean'],
  });
  assert.equal(existsSync(marker), false);
  // The twin: without the filter key the same repository starts.
  world.toy.run('config', '--unset', 'filter.toy.clean');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('includes, a moved work tree and drivers refuse; inert keys pass', async (t) => {
  const world = await toyWorld(t);
  for (const [key, value] of [
    ['include.path', 'elsewhere.config'],
    ['core.worktree', '..'],
    ['core.attributesFile', 'attributes'],
    ['diff.toy.textconv', 'cat'],
    ['gpg.program', 'toy-signer'],
    ['core.sshCommand', 'toy-shell'],
  ] as const) {
    world.toy.run('config', key, value);
    const refused = await admitPlan(world.admission());
    assert.equal(reasonOf(refused), 'unsafe_git_configuration', key);
    // Git names section and key in lower case.
    assert.deepEqual(
      refused.outcome === 'refused' && 'keys' in refused && refused.keys,
      [key.toLowerCase()],
      key,
    );
    world.toy.run('config', '--unset', key);
  }
  for (const [key, value] of [
    ['user.name', 'Toy Author'],
    ['remote.origin.url', 'https://example.invalid/toy.git'],
    ['branch.main.remote', 'origin'],
    ['core.autocrlf', 'false'],
    ['core.hooksPath', 'toy-hooks'],
    ['temrax.toy', 'x'],
  ] as const)
    world.toy.run('config', key, value);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('an ordinary setting of a project passes, and its doubtful neighbour is named', async (t) => {
  const world = await toyWorld(t);
  /** The keys with which the admission refuses. None when it lets the plan start. */
  const named = async (key: string, value: string) => {
    world.toy.run('config', key, value);
    const answer = await admitPlan(world.admission());
    world.toy.run('config', '--unset', key);
    if (reasonOf(answer) !== 'admitted') assert.equal(reasonOf(answer), 'unsafe_git_configuration');
    return 'keys' in answer ? answer.keys : [];
  };
  for (const [key, value, reason] of HARMLESS)
    assert.deepEqual(await named(key, value), [], `${key}: ${reason}`);
  for (const [key, value] of DOUBTFUL) {
    // Git names section and key in lower case and keeps what stands between them.
    const [section, ...rest] = key.split('.');
    const last = rest.pop()!.toLowerCase();
    assert.deepEqual(await named(key, value), [[section, ...rest, last].join('.')], key);
  }
  // A sign-in in the address of a key is left out of what is shown.
  const address = 'url.https://user:' + 'invented-token' + '@example.invalid/';
  assert.deepEqual(await named(`${address}.insteadOf`, 'https://example.invalid/'), [
    'url.https://***@example.invalid/.insteadof',
  ]);
  assert.deepEqual(await named('url.https://example.invalid/.insteadOf', 'https://a.invalid/'), [
    'url.https://example.invalid/.insteadof',
  ]);
  for (const [key, value] of HARMLESS) world.toy.run('config', key, value);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('a remote named as an address is refused with any variable, and shown without the sign-in in it', async (t) => {
  const { toy } = await toyWorld(t);
  const signIn = 'user:' + 'invented-token' + '@example.invalid';
  for (const [name, shown] of [
    [`https://${signIn}/a/b.git`, 'https://***@example.invalid/a/b.git'],
    [`${signIn}:a/b.git`, '***@example.invalid:a/b.git'],
    ['git@example.invalid:a/b.git', 'git@example.invalid:a/b.git'],
    ['https://example.invalid/a/b.git', 'https://example.invalid/a/b.git'],
  ] as const)
    for (const variable of ['uploadpack', 'url', 'example']) {
      toy.run('config', `remote.${name}.${variable}`, 'x');
      assert.deepEqual(await untrustedConfigurationKeys(toy), [`remote.${shown}.${variable}`]);
      toy.run('config', '--unset', `remote.${name}.${variable}`);
    }
});

test('a candidate with a submodule is refused; nothing inside it is read', async (t) => {
  const world = await toyWorld(t);
  world.toy.run('update-index', '--add', '--cacheinfo', `160000,${world.base},toy-sub`);
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy submodule');
  const { plan, inventory } = await world.planNow();
  assert.equal(
    reasonOf(await admitPlan(world.admission({ basePlan: plan, inventory }))),
    'unsupported_submodule',
  );
});

test('index bits cannot hide a changed file: every file is compared by content', async (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const world = await toyWorld(t);
    world.toy.run('update-index', flag, 'toy/src/beta.ts');
    world.toy.write({ 'toy/src/beta.ts': 'export const beta = 99;\n' });
    // Git's own status trusts the bit and sees nothing.
    assert.equal(world.toy.run('status', '--porcelain'), '', flag);
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', flag);
    // The twin: the bit set on an unchanged file starts.
    world.toy.write({ 'toy/src/beta.ts': 'export const beta = 3;\n' });
    assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted', flag);
  }
});

test('only the .gitignore files of the tree ignore; the exclude file hides nothing', async (t) => {
  const world = await toyWorld(t);
  // The tree's .gitignore ignores build output: it is not part of the bound tree.
  world.toy.write({ 'toy-build-output/result.txt': 'built\n' });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  // The repository's exclude file is not read: what it would hide still refuses.
  writeFileSync(join(world.toy.repository, '.git', 'info', 'exclude'), 'toy/src/gamma.ts\n');
  world.toy.write({ 'toy/src/gamma.ts': 'export const gamma = 1;\n' });
  assert.equal(world.toy.run('status', '--porcelain'), '');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
});

test('only the built-in conversion under committed attributes can differ from the blob', async (t) => {
  const crlf = (text: string) => text.split('\n').join('\r\n');
  const cases: [string, string, (world: Awaited<ReturnType<typeof toyWorld>>) => void][] = [
    [
      'line ends under core.autocrlf',
      'admitted',
      (world) => {
        world.toy.run('config', 'core.autocrlf', 'true');
        rmSync(join(world.toy.repository, 'toy/src/beta.ts'));
        world.toy.run('checkout', '--', 'toy/src/beta.ts');
        assert.match(
          world.toy.run('ls-files', '--eol', '--', 'toy/src/beta.ts'),
          /^i\/lf\s+w\/crlf/u,
        );
      },
    ],
    [
      'an ident attribute from the info folder',
      'dirty_tree',
      (world) => {
        writeFileSync(join(world.toy.repository, '.git', 'info', 'attributes'), '*.md ident\n');
        world.toy.write({ 'docs/toy.md': '$Id: x $\nchanged\n' });
      },
    ],
    [
      'line ends by a live text attribute',
      'dirty_tree_line_endings',
      (world) => {
        writeFileSync(
          join(world.toy.repository, '.git', 'info', 'attributes'),
          '*.ts text eol=crlf\n',
        );
        world.toy.write({ 'toy/src/beta.ts': crlf('export const beta = 3;\n') });
      },
    ],
    [
      'a working-tree encoding',
      'dirty_tree',
      (world) => {
        writeFileSync(
          join(world.toy.repository, '.git', 'info', 'attributes'),
          '*.ts working-tree-encoding=UTF-16LE\n',
        );
        writeFileSync(
          join(world.toy.repository, 'toy', 'src', 'beta.ts'),
          Buffer.from('export const beta = 3;\n', 'utf16le'),
        );
      },
    ],
  ];
  for (const [name, expected, change] of cases) {
    const world = await toyWorld(t);
    change(world);
    assert.equal(reasonOf(await admitPlan(world.admission())), expected, name);
  }
});

test('a changed executable bit or a link replaced by a file refuses', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows records no executable bit and needs privileges for links');
    return;
  }
  const world = await toyWorld(t);
  chmodSync(join(world.toy.repository, 'toy', 'src', 'beta.ts'), 0o755);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  chmodSync(join(world.toy.repository, 'toy', 'src', 'beta.ts'), 0o644);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  // A folder of the tree replaced by a link to a copy of it.
  const linked = await toyWorld(t);
  const copy = join(temporaryFolder(t, 'copy'), 'src');
  cpSync(join(linked.toy.repository, 'toy', 'src'), copy, { recursive: true });
  rmSync(join(linked.toy.repository, 'toy', 'src'), { recursive: true });
  symlinkSync(copy, join(linked.toy.repository, 'toy', 'src'), 'dir');
  assert.equal(reasonOf(await admitPlan(linked.admission())), 'dirty_tree');
});

test('a case variant of a tracked file is an untracked file where names keep their case', async (t) => {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    t.skip('the file system compares names without case');
    return;
  }
  const world = await toyWorld(t);
  world.toy.run('config', 'core.ignorecase', 'true');
  world.toy.write({ 'toy/src/Beta.ts': 'export const beta = 99;\n' });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
});

test('a graft file cannot make the base an ancestor', async (t) => {
  const world = await toyWorld(t);
  const branch = world.toy.run('rev-parse', '--abbrev-ref', 'HEAD');
  world.toy.run('checkout', '--quiet', '-b', 'sibling', world.ancestor);
  const sibling = world.toy.commit({ 'side.txt': 'side\n' }, 'Toy sibling');
  world.toy.run('checkout', '--quiet', branch);
  writeFileSync(join(world.toy.repository, '.git', 'info', 'grafts'), `${world.head} ${sibling}\n`);
  // Positive control: Git itself, as configured, now calls the sibling an ancestor.
  world.toy.run('merge-base', '--is-ancestor', sibling, world.head);
  const atSibling = await world.planNow({ base: sibling });
  assert.equal(
    reasonOf(
      await admitPlan(
        world.admission({
          base: sibling,
          basePlan: atSibling.plan,
          inventory: atSibling.inventory,
        }),
      ),
    ),
    'base_not_ancestor',
  );
});
