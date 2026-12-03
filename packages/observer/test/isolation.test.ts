// REQ-OBS-006 "send nothing" and dependency table row 10: the observer's modules import only the
// shared kernel and local Node modules, and Git runs only the listed plumbing subcommands.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  gitReadForms,
  gitSubcommands,
  readCommitDeliveries,
  readDeliveryMerges,
  readProcessState,
} from '../src/index.ts';
import { runGit } from '../src/git-ref-destination.ts';
import { world } from './support/world.ts';

const source = join(import.meta.dirname, '..', 'src');
const allowed = new Set([
  'node:child_process',
  'node:crypto',
  'node:fs',
  'node:path',
  '@temrax/core/observation',
  '@temrax/pricing',
  '@temrax/schema/observer-event',
]);

test('the sources import only local Node modules, the shared kernel and each other', () => {
  for (const name of readdirSync(source)) {
    const text = readFileSync(join(source, name), 'utf8');
    const specifiers = [...text.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(\s*'([^']+)'/gu)].map(
      (match) => match[1] ?? match[2]!,
    );
    for (const specifier of specifiers)
      assert.ok(
        allowed.has(specifier) || /^\.\/[a-z-]+\.ts$/u.test(specifier),
        `${name}: ${specifier}`,
      );
    assert.doesNotMatch(text, /\bfetch\s*\(|\bWebSocket\b|\brequire\s*\(/u, name);
  }
  const manifest = JSON.parse(readFileSync(join(source, '..', 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@temrax/core',
    '@temrax/pricing',
    '@temrax/schema',
  ]);
});

test('the delivery and process readers run only read-only Git forms, with checked arguments', async (t) => {
  assert.deepEqual([...gitReadForms].sort(), [
    'branch-refs',
    'current-branch',
    'file-at',
    'first-parent-log',
    'on-main-line',
    'reflog',
    'refs-containing',
    'tree-files',
    'trees-off-main',
    'worktrees',
  ]);
  const root = world(t);
  // An argument that could become an option or leave the repository is refused before Git runs.
  await assert.rejects(readProcessState(root, '--output=x', { rules: ['RULES.md'] }), TypeError);
  await assert.rejects(
    readDeliveryMerges(root, { main: '--all', registry: 'docs/packages.md', idPattern: '^T$' }),
    TypeError,
  );
  await assert.rejects(
    readDeliveryMerges(root, {
      main: 'refs/heads/toy-main',
      registry: '../outside.md',
      idPattern: '^T$',
    }),
    TypeError,
  );
  await assert.rejects(
    readCommitDeliveries(root, { commits: ['HEAD'], merges: [], main: 'refs/heads/toy-main' }),
    TypeError,
  );
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'local-git.ts'), 'utf8');
  for (const word of [
    'push',
    'fetch',
    'commit',
    'checkout',
    'update-ref',
    'reset',
    'worktree add',
    'remove',
  ])
    assert.doesNotMatch(source, new RegExp(`'${word}'`, 'u'), word);
});

test('Git runs only plumbing subcommands; push, fetch and porcelain are refused before a process', async (t) => {
  assert.deepEqual([...gitSubcommands].sort(), [
    'cat-file',
    'commit-tree',
    'for-each-ref',
    'hash-object',
    'mktree',
    'rev-list',
    'update-ref',
  ]);
  const root = world(t);
  for (const subcommand of [
    'push',
    'fetch',
    'remote',
    'commit',
    'checkout',
    'update-index',
    'gc',
    '-c',
  ])
    await assert.rejects(runGit(root, [subcommand]), /Git subcommand not allowed/u);
  await assert.rejects(runGit(root, []), /Git subcommand not allowed/u);
});
