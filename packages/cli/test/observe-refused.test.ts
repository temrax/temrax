// When a delivery counts as refused, and which pull request it was. Every commit and time is invented.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StoredDecision } from '@temrax/observer';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { attemptOf, refusedOf, type TestRun } from '../src/observe-refused.ts';
import { git } from './support/observed.ts';

const at = (minute: number) => `2030-01-02T10:${String(minute).padStart(2, '0')}:00.000Z`;
const [first, second] = ['a'.repeat(40), 'b'.repeat(40)] as const;
const decided = (minute: number, decision: 'merge' | 'block', head: string, pullRequest = 7) =>
  ({
    ...{ pullRequest, head, merge: null, digest: `${minute}`, decidedAt: at(minute) },
    said: { decision, reasons: decision === 'block' ? ['changes_requested'] : [] },
  }) as StoredDecision;
const ran = (minute: number, reason: string | null, head: string): TestRun => ({
  ...{ head, at: at(minute), reason },
});
const tried = (minute: number, head: string) => ({ pullRequest: 7, head, at: at(minute) });

test('the last delivery that a record explains says whether a change is refused', () => {
  const reasons = (...given: Parameters<typeof refusedOf>) =>
    refusedOf(...given).map((item) => [item.head, ...item.reasons]);
  const red = ran(1, 'red_evidence', first);
  assert.deepEqual(reasons([tried(2, first)], [], [red]), [[first, 'red_evidence']]);
  // A delivery without a record, and a run that came only after it, say nothing.
  assert.deepEqual(reasons([tried(2, first)], [], []), []);
  assert.deepEqual(reasons([tried(2, first)], [], [ran(3, 'red_evidence', first)]), []);
  // The next one on the same commit passed, and one on another commit was refused by the gate.
  const green = ran(4, null, first);
  assert.deepEqual(reasons([tried(5, first)], [], [red, green]), []);
  const blocked = decided(7, 'block', second);
  assert.deepEqual(reasons([tried(2, first), tried(7, second)], [blocked], [red]), [
    [second, 'changes_requested'],
  ]);
  // The gate decides after the tests. A red run after its decision is a later delivery.
  const passed = decided(3, 'merge', first);
  assert.deepEqual(reasons([tried(5, first)], [passed], [red]), []);
  assert.deepEqual(reasons([tried(5, first)], [passed], [ran(4, 'no_results', first)]), [
    [first, 'no_results'],
  ]);
});

test('the commit of a checkout is that of the pull request unless a record names another one', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-attempt-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  git(folder, null, 'init', '--quiet', '--initial-branch=main');
  const asked = {
    repository: 'toy-org/toy-repo',
    pullRequest: 7,
    program: undefined,
    git: testGit,
  };
  assert.deepEqual(await attemptOf(folder, asked, [], at(1)), []);
  git(folder, at(0), 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Work');
  const head = git(folder, null, 'rev-parse', 'HEAD');
  const attempt = { pullRequest: 7, head, at: at(1) };
  assert.deepEqual(await attemptOf(folder, asked, [], at(1)), [attempt]);
  assert.deepEqual(await attemptOf(folder, asked, [decided(0, 'block', head)], at(1)), [attempt]);
  assert.deepEqual(await attemptOf(folder, asked, [decided(0, 'block', head, 8)], at(1)), []);
  assert.deepEqual(await attemptOf(folder, { ...asked, pullRequest: null }, [], at(1)), []);
  assert.deepEqual(await attemptOf(folder, null, [], at(1)), []);
});
