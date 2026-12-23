// What a project's configuration was at an earlier commit, read from a real repository.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { workSettings } from '@temrax/core/config';
import { configHistory } from '../src/ui/config-history.ts';
import { git } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

test('each commit has the configuration of its own time, or none that anybody can read', async (t) => {
  const folder = join(makeWorld(t).root, 'toy');
  mkdirSync(folder);
  git(folder, null, 'init', '--quiet', '--initial-branch=main');
  const commit = (file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    git(folder, null, 'add', '--', file);
    const message = ['commit', '--quiet', '--no-gpg-sign', '-m', `Change ${file}`];
    git(folder, '2030-01-01T00:00:00Z', ...message);
    return git(folder, null, 'rev-parse', 'HEAD');
  };
  const before = commit('README.md', 'A toy.\n');
  const first = commit('temrax.config.json', '{"schemaVersion":2}\n');
  const same = commit('README.md', 'Still a toy.\n');
  const broken = commit('temrax.config.json', '{"schemaVersion":');
  const work = '{"schemaVersion":9,"work":{"timeoutMs":60000}}\n';
  const later = commit('temrax.config.json', work);

  const missing = 'f'.repeat(40);
  const history = await configHistory(folder, [before, first, same, broken, later, missing, same]);
  assert.deepEqual([...history.keys()], [first, same, later]);
  // Two commits with the same file share what was read once.
  assert.equal(history.get(first), history.get(same));
  assert.equal(workSettings(history.get(later)!).timeoutMs, 60_000);
  assert.equal((await configHistory(join(folder, '.git', 'refs'), [])).size, 0);
});

test('a damaged temrax.config.json blob keeps the configurations of healthy commits (item D)', async (t) => {
  const folder = join(makeWorld(t).root, 'damaged-config');
  mkdirSync(folder);
  git(folder, null, 'init', '--quiet', '--initial-branch=main');
  const commit = (file: string, text: string) => {
    writeFileSync(join(folder, file), text);
    git(folder, null, 'add', '--', file);
    git(
      folder,
      '2030-01-01T00:00:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      `Change ${file}`,
    );
    return git(folder, null, 'rev-parse', 'HEAD');
  };
  const first = commit('temrax.config.json', '{"schemaVersion":2}\n');
  const damaged = commit('temrax.config.json', '{"schemaVersion":7}\n');
  const later = commit('temrax.config.json', '{"schemaVersion":9,"work":{"timeoutMs":60000}}\n');
  const damagedBlob = git(folder, null, 'rev-parse', `${damaged}:temrax.config.json`);
  const blobFile = join(folder, '.git', 'objects', damagedBlob.slice(0, 2), damagedBlob.slice(2));
  chmodSync(blobFile, 0o666);
  writeFileSync(blobFile, Buffer.alloc(32, 0));

  const history = await configHistory(folder, [first, damaged, later]);
  assert.equal(history.has(first), true);
  assert.equal(history.has(damaged), false);
  assert.equal(workSettings(history.get(later)!).timeoutMs, 60_000);
});
