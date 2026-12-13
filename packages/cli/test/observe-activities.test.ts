import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { storeContract } from '@temrax/verify';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { collectActivities } from '../src/observe-activities.ts';
import { git } from './support/observed.ts';

test('only the validated store supplies a contract clock, never the collection or account alone', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'activity-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const ref = 'refs/temrax/contracts';
  const config = resolveConfig({ project: '{"schemaVersion":5}' });
  const digest = await storeContract(
    { repository, git: testGit, ref },
    {
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'TOY.1',
      scope: ['toy/'],
      risks: [],
      criteria: [{ id: 'toy-case', tests: ['toy/test/alpha.test.ts'] }],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'toy-architect' },
    },
    [],
  );
  const written = Number(git(repository, null, 'show', '-s', '--format=%ct', ref)) * 1000;
  const collect = (account?: string) =>
    collectActivities(
      config,
      repository,
      () => testGit,
      { stream: 'operational', observedAt: '2026-01-01T00:00:00Z' },
      [],
      account,
    );
  const [item] = await collect();
  assert.equal(item?.kind, 'delivery_activity');
  assert.deepEqual(item.payload, { action: 'contract', record: digest });
  assert.deepEqual(item.context, { delivery: 'TOY.1' });
  assert.equal(item.occurredAt, new Date(written).toISOString());
  assert.deepEqual(await collect('toy-owner'), []);
  // A new commit with the same tree but without the store's fixed message invalidates the clock.
  const tip = git(repository, null, 'commit-tree', ref + '^{tree}', '-p', ref, '-m', 'toy');
  git(repository, null, 'update-ref', ref, tip);
  const [gap] = await collect();
  assert.equal(gap?.kind, 'gap');
  assert.equal(gap.payload.reason, 'invalid_record');
});
