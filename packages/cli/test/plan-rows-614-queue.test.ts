import assert from 'node:assert/strict';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { commitAll } from './support/test-command.ts';
import { file, pr, queue, task, project, fixture, settings } from './support/team-plan.ts';

for (const next of [pr, null])
  for (const failure of ['none', 'base', 'change']) {
    test(
      'queue to ' + (next ?? 'unset') + ' admits the PR and judges both sets, failure: ' + failure,
      async (t) => {
        const original = project([task('alpha', failure === 'base' ? 'fail' : 'pass')], queue);
        const proposed = project([task('delta', failure === 'change' ? 'fail' : 'pass')], next);
        const f = fixture(t, original, { [file]: JSON.stringify(proposed) });
        assert.equal((await f.check()).outcome, 'admitted');
        assert.deepEqual(f.starts(), []);
        const result = await f.group(f.commit(f.base), f.base);
        assert.equal(
          result.outcome,
          failure === 'none' ? 'passed' : 'blocked',
          JSON.stringify(result),
        );
        assert.equal(result.failedRules, failure === 'none' ? undefined : failure);
        assert.deepEqual(result.runs, { base: 1, change: 1 });
        assert.deepEqual([...new Set(f.starts())], ['alpha', 'delta']);
      },
    );
  }

test('invalid proposals stop before either rule set, then the corrected proposal passes both', async (t) => {
  const corrected = {
    ...project([task('delta')]),
    agents: settings.agents,
    models: settings.models,
  };
  const f = fixture(t, project(), { [file]: JSON.stringify(corrected) });
  const invalid = [
    ['{', 'invalid_json'],
    [JSON.stringify({ ...corrected, schemaVersion: 99 }), 'unsupported_version'],
    [JSON.stringify({ ...corrected, ...teamProject }), 'team_check_mode_conflict'],
    [
      JSON.stringify(corrected, (key, value) => (key === 'reports' ? undefined : value)),
      'invalid_document',
    ],
    [
      JSON.stringify({ ...corrected, agents: [{ ...settings.agents[0], profiles: ['absent'] }] }),
      'invalid_reference',
    ],
  ] as const;
  for (const [text, detail] of invalid) {
    const head = commitAll(f.repository, { [file]: text });
    const result = await f.check(
      { pull_request: { ...f.pull.pull_request, head: { sha: head } } },
      { GITHUB_SHA: f.commit(f.base, head) },
    );
    assert.partialDeepStrictEqual(result, {
      outcome: 'blocked',
      reason: 'new_configuration_refused',
      detail,
    });
    assert.deepEqual(f.starts(), []);
  }
  f.gitRun('switch', '-q', '--detach', f.merge);
  assert.equal((await f.check()).outcome, 'passed');
  assert.deepEqual(f.starts(), ['alpha', 'delta']);
});
