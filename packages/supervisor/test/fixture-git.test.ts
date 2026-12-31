// The fixtures' own answer to `rev-parse HEAD` is Git's answer, or none.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { plainHead, withoutMaintenance } from './support/fixture-git.ts';
import { testGit } from './support/real-git.ts';

const asked = ['rev-parse', 'HEAD'];
const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  ...withoutMaintenance,
};

for (const format of ['sha1', 'sha256'])
  test(`the head of a fixture is read as Git names it, ${format}`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'temrax-fixture-git-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const top = join(root, 'top');
    const identity = ['-c', 'user.name=Toy', '-c', 'user.email=toy@example.invalid'];
    const git = (folder: string, ...args: string[]) =>
      execFileSync(testGit, ['-C', folder, ...identity, '-c', 'commit.gpgsign=false', ...args], {
        encoding: 'utf8',
        env: environment,
      }).trim();
    const commit = (folder: string) => git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'x');
    const same = (folder: string) => {
      const answer = plainHead(folder, asked);
      assert.equal(answer, git(folder, ...asked));
    };
    mkdirSync(top);
    git(top, 'init', '--quiet', '--initial-branch', 'main/of-toys-ä', `--object-format=${format}`);
    // Without a commit there is no answer, and Git refuses.
    assert.equal(plainHead(top, asked), null);
    for (let count = 0; count < 2; count++) {
      commit(top);
      same(top);
    }
    const linked = join(root, 'linked');
    git(top, 'worktree', 'add', '--quiet', '-b', 'topic', linked);
    commit(linked);
    same(linked);
    same(top);
    assert.notEqual(plainHead(linked, asked), plainHead(top, asked));
    git(linked, 'checkout', '--quiet', '--detach', 'HEAD~1');
    same(linked);
    // A packed ref, a bare repository, a folder below the top and other commands are left to Git.
    git(top, 'pack-refs', '--all', '--prune');
    assert.equal(plainHead(top, asked), null);
    commit(top);
    same(top);
    git(top, 'clone', '--quiet', '--bare', top, join(root, 'bare'));
    assert.equal(plainHead(join(root, 'bare'), asked), null);
    mkdirSync(join(top, 'below'));
    assert.equal(plainHead(join(top, 'below'), asked), null);
    for (const args of [
      ['rev-parse', 'HEAD~1'],
      ['rev-parse', 'main'],
      ['rev-parse', '--short', 'HEAD'],
      ['status'],
    ])
      assert.equal(plainHead(top, args), null);
    // An environment that names another repository, and a repository that Git refuses.
    process.env.GIT_DIR = join(root, 'bare');
    try {
      assert.equal(plainHead(top, asked), null);
    } finally {
      delete process.env.GIT_DIR;
    }
    same(top);
    const objects = join(top, '.git', 'objects');
    renameSync(objects, objects + '-away');
    assert.equal(plainHead(top, asked), null);
    renameSync(objects + '-away', objects);
    same(top);
    writeFileSync(join(top, '.git', 'HEAD'), 'ref: refs/tags/toy\n');
    assert.equal(plainHead(top, asked), null);
  });
