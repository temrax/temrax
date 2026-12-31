import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkSubmodules,
  hidingIgnoreFiles,
  isWorkingTreeClean,
  untrustedConfigurationKeys,
} from '@temrax/verify';
import { commitIndex, untrackedEntries } from '../../verify/src/git.ts';
import { runCommand } from '../src/commands/run-command.ts';
import { git } from './support/gate-world.ts';
import { CONTRACT, verifyWorld } from './support/verify.ts';
import type { ContractHead } from '@temrax/schema/verify';
import { verifyMerge } from '../src/verify.ts';
import { gitPath } from './support/world.ts';
import { save, prepare, pair } from './support/verify-module.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('receipt inputs include an ignored file below the checkout root', async (t) => {
  for (const { target, head, folder } of pair(t)) {
    assert.deepEqual(await untrackedEntries(target, head), []);
    writeFileSync(join(folder, 'cache.txt'), 'revision one\n');
    assert.equal(await isWorkingTreeClean(target, head), true);
    assert.deepEqual(await untrackedEntries(target, head), ['library/cache.txt']);
  }
});

test('step boundaries see an added ignore file in a tracked directory', async (t) => {
  for (const { target, head, folder } of pair(t)) {
    const index = commitIndex(target, head);
    try {
      assert.deepEqual(await index.untrackedEntries(), []);
      writeFileSync(join(folder, 'state', '.gitignore'), '# build metadata\n');
      assert.deepEqual(await index.untrackedFiles(true), []);
      assert.deepEqual(await index.untrackedEntries(), ['library/state/.gitignore']);
    } finally {
      await index.close();
    }
  }
});

test('the child store uses only ordinary object folders', async (t) => {
  const [plain, child] = pair(t);
  for (const { target, head } of [plain!, child!])
    assert.equal(await isWorkingTreeClean(target, head), true);
  const { target, head, folder } = child!;
  git(folder, ['repack', '-ad']);
  assert.equal(await isWorkingTreeClean(target, head), true);
  const store = git(folder, ['rev-parse', '--absolute-git-dir']);
  const pack = join(store, 'objects', 'pack');
  const sibling = join(store, 'unused-pack');
  renameSync(pack, sibling);
  symlinkSync(sibling, pack, 'junction');
  assert.deepEqual((await checkSubmodules(target, head)).issue?.submodules, ['library']);
  assert.equal(await isWorkingTreeClean(plain!.target, plain!.head), true);
});

test('the local active selector of a recursive clone accepts just the standard value', async (t) => {
  for (const child of [false, true]) {
    const w = verifyWorld(t);
    const clone = join(w.root, 'cloned');
    git(w.root, [
      'clone',
      '--quiet',
      '--no-hardlinks',
      '--recurse-submodules',
      w.repository,
      clone,
    ]);
    assert.equal(git(clone, ['config', '--local', 'submodule.active']), '.');
    const { target, head } = prepare(clone, child);
    assert.deepEqual(await untrustedConfigurationKeys(target), []);
    git(target.repository, ['config', 'submodule.active', 'elsewhere']);
    assert.deepEqual(await untrustedConfigurationKeys(target), ['submodule.active']);
    git(target.repository, ['config', 'submodule.active', '.']);
    assert.deepEqual(await untrustedConfigurationKeys(target), []);
    assert.equal(await isWorkingTreeClean(target, head), true);
  }
});

test('a step adding even an empty ignore file changes the verified tree', async (t) => {
  for (const child of [false, 'nested'] as const) {
    const w = verifyWorld(t);
    const { target, base } = prepare(w.repository, child);
    const path = child ? 'library/library' : 'library';
    writeFileSync(
      join(w.repository, 'test', 'metadata.test.mjs'),
      `import test from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('metadata', () => writeFileSync('${path}/state/.gitignore', ''));\n`,
    );
    save(w.repository);
    const checked = await verifyMerge(w.host, target, base, CONTRACT as unknown as ContractHead);
    assert.ok(checked);
    assert.equal(checked.green, null);
    assert.equal(checked.result.reason, 'stale_plan', JSON.stringify(checked.result));
  }
});

test('Gradle binary cleanup preserves a submodule and clears an ordinary folder', async (t) => {
  for (const child of [false, true]) {
    const w = verifyWorld(t);
    const { folder } = prepare(w.repository, child);
    const binary = join(folder, 'build/test-results/unit/binary');
    mkdirSync(binary, { recursive: true });
    const result = join(binary, 'results.bin');
    writeFileSync(result, 'previous');
    const report = join(w.root, 'gradle.json');
    await runCommand(
      {
        name: 'checks',
        cwd: '.',
        file: null,
        start: process.execPath,
        args: ['--version'],
        git: gitPath(),
        format: 'junit-xml',
        reports: [{ files: 'library/build/test-results/*/*.xml' }],
      },
      report,
      w.repository,
    );
    const answer = JSON.parse(readFileSync(report, 'utf8'));
    if (child) {
      assert.match(answer.refusal, /submodule/u);
      assert.equal(answer.process.command, null);
      assert.equal(readFileSync(result, 'utf8'), 'previous');
    } else {
      assert.equal(answer.refusal, null);
      assert.equal(existsSync(result), false);
    }
  }
});

test('managed report cleanup respects the module boundary from either working directory', async (t) => {
  for (const child of [false, true]) {
    const w = verifyWorld(t);
    const { folder } = prepare(w.repository, child);
    const output = join(folder, 'cache.txt');
    for (const cwd of ['.', 'library']) {
      writeFileSync(output, 'previous\n');
      const report = join(w.root, `report-${cwd === '.' ? 'root' : 'library'}.json`);
      const files = cwd === '.' ? 'library/cache.txt' : 'cache.txt';
      const code = await runCommand(
        {
          name: 'checks',
          cwd,
          file: null,
          start: process.execPath,
          args: ['--version'],
          git: gitPath(),
          format: 'junit-xml',
          reports: [{ files }],
        },
        report,
        w.repository,
      );
      assert.equal(code, 0);
      const result = JSON.parse(readFileSync(report, 'utf8'));
      if (child) {
        assert.match(result.refusal, /submodule/u);
        assert.equal(result.process.command, null);
        assert.equal(readFileSync(output, 'utf8'), 'previous\n');
      } else {
        assert.equal(result.refusal, null);
        assert.equal(existsSync(output), false);
      }
    }
  }
});

test('1.1.0 #682 ignoresFolders and hidingIgnoreFiles route submodule paths by longest prefix', async (t) => {
  const w = verifyWorld(t);
  const { target, head } = prepare(w.repository, 'nested');
  const outer = join(w.repository, 'library');
  const inner = join(outer, 'library');
  // Add whole-ignored folders (`cache-dir/`) inside both outer and nested submodules.
  writeFileSync(join(outer, '.gitignore'), 'cache.txt\nstate/.gitignore\ncache-dir/\n');
  writeFileSync(join(inner, '.gitignore'), 'cache.txt\nstate/.gitignore\ncache-dir/\n');
  save(inner);
  git(outer, ['add', '.gitignore', 'library']);
  git(outer, ['commit', '-qm', 'Add cache-dir ignore']);
  git(w.repository, ['add', 'library']);
  git(w.repository, ['commit', '-qm', 'Update submodules with cache-dir ignore']);
  const updatedHead = git(w.repository, ['rev-parse', 'HEAD']);
  assert.notEqual(updatedHead, head);

  mkdirSync(join(outer, 'cache-dir'), { recursive: true });
  mkdirSync(join(inner, 'cache-dir'), { recursive: true });
  writeFileSync(join(outer, 'cache-dir', '.gitignore'), '*.tmp\n');
  writeFileSync(join(inner, 'cache-dir', '.gitignore'), '*.tmp\n');

  const index = commitIndex(target, updatedHead);
  try {
    // Submodule root itself is never hidden by an ignored folder.
    assert.equal(await index.ignoresFolders(['library']), false);
    assert.equal(await index.ignoresFolders(['library/library']), false);
    // Tracked directories inside outer and nested submodules are not ignored as a whole.
    assert.equal(await index.ignoresFolders(['library/state']), false);
    assert.equal(await index.ignoresFolders(['library/library/state']), false);
    // Whole-ignored folders inside outer and nested submodules delegate to their owning child commit.
    assert.equal(await index.ignoresFolders(['library/cache-dir']), true);
    assert.equal(await index.ignoresFolders(['library/library/cache-dir']), true);
  } finally {
    await index.close();
  }

  // Whole-ignored child folders do not appear in hidingIgnoreFiles; a tracked-dir ignore file does.
  assert.equal(await hidingIgnoreFiles(target, updatedHead), '[]');
  writeFileSync(join(inner, 'state', '.gitignore'), '*\n');
  const hidden = JSON.parse(await hidingIgnoreFiles(target, updatedHead)) as [string, string][];
  assert.equal(hidden.length, 1);
  assert.equal(hidden[0]![0], 'library/library/state/.gitignore');
});
