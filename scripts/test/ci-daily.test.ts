import assert from 'node:assert/strict';
import test from 'node:test';
import { report } from '../ci/daily-issue.ts';
import { recentFullRun } from '../ci/full-ci.ts';

const repository = { id: 71, full_name: 'temrax/temrax' };
const run = {
  id: 103,
  run_attempt: 1,
  repository,
  head_repository: repository,
  head_branch: 'main',
  head_sha: 'a'.repeat(40),
  path: '.github/workflows/ci.yml',
  event: 'schedule',
  created_at: '2030-01-02T00:00:00Z',
  status: 'completed',
  conclusion: 'success',
};
const red = { repository, workflow_run: { ...run, conclusion: 'failure' } };

test('only an unsuccessful scheduled CI on main creates or updates the daily issue', () => {
  const action = report(red, () => []);
  assert.deepEqual(action?.args, ['create', '--title', 'Daily CI on main needs attention']);
  assert.ok(action?.body.includes('https://github.com/temrax/temrax/actions/runs/103/attempts/1'));
  assert.ok(action?.body.includes(run.head_sha));
  const issue = {
    title: 'Daily CI on main needs attention',
    number: 42,
    state: 'open',
    user: { login: 'github-actions[bot]' },
  };
  const issues = [
    { ...issue, number: 1, user: { login: 'somebody' } },
    { ...issue, number: 2, pull_request: {} },
    { ...issue, number: 3, state: 'closed' },
    issue,
  ];
  assert.deepEqual(report(red, () => issues)?.args, ['comment', '42']);
  assert.deepEqual(
    report({ repository, workflow_run: { ...run, conclusion: 'cancelled' } }, () => issues)?.args,
    ['comment', '42'],
  );
  for (const change of [
    { conclusion: 'success' },
    { event: 'pull_request' },
    { event: 'workflow_dispatch' },
    { head_branch: 'topic' },
    { path: '.github/workflows/release.yml' },
    { head_repository: { id: 92 } },
    { status: 'in_progress' },
  ]) {
    assert.equal(
      report({ repository, workflow_run: { ...red.workflow_run, ...change } }, () =>
        assert.fail('no API call expected'),
      ),
      undefined,
    );
  }
  assert.throws(
    () =>
      report({ repository, workflow_run: { ...red.workflow_run, head_sha: 'invalid' } }, () => []),
    /invalid daily run/,
  );
});

test('only a recent full result can enable mapped groups, a later cancelled run blocks them', async () => {
  const jobs = ['plan', 'ci-gate', 'windows-proof', 'windows-test (part 1 of 1)'].map((name) => ({
    name,
    ...run,
    run_id: 103,
  }));
  const now = Date.parse(run.created_at) + 1000;
  const daily =
    (overrides: Partial<typeof run> = {}, matrix = jobs, manual: Partial<typeof run>[] = []) =>
    async (path: string) => {
      if (path === '/actions/runs/103/attempts/1/jobs?per_page=100')
        return { total_count: matrix.length, jobs: matrix };
      const records = path.includes('event=schedule') ? [{ ...run, ...overrides }] : manual;
      return { total_count: records.length, workflow_runs: records };
    };
  assert.equal(await recentFullRun(daily(), now), true);
  assert.equal(await recentFullRun(daily(), now + 86_400_000), false);
  assert.equal(await recentFullRun(daily(), now - 2000), false);
  assert.equal(await recentFullRun(daily({ conclusion: 'failure' }), now), false);
  assert.equal(await recentFullRun(daily({}, jobs.slice(0, -1)), now), false);
  assert.equal(
    await recentFullRun(
      daily({}, jobs, [{ ...run, event: 'workflow_dispatch', id: 104, conclusion: 'cancelled' }]),
      now,
    ),
    false,
  );
  assert.equal(
    await recentFullRun(
      daily({ id: 100, conclusion: 'cancelled' }, jobs, [{ ...run, event: 'workflow_dispatch' }]),
      now,
    ),
    true,
  );
  assert.equal(
    await recentFullRun(async () => {
      throw new Error('unreadable');
    }, now),
    false,
  );
});
