// Probe M7.10r2 never lands. The pull request merge has two parents and the queue commit has one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

test('the commit under test has exactly two parents', () => {
  const commit = execFileSync('git', ['cat-file', '-p', 'HEAD'], { encoding: 'utf8' });
  const parents = commit.split('\n').filter((line) => line.startsWith('parent '));
  assert.equal(parents.length, 2);
});
