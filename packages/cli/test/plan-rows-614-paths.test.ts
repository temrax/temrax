import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseStackRequest } from '@temrax/schema/stack-protocol';
import { adapter } from './support/queue-world.ts';
import { file, task, project, omitted, skipped, fixture } from './support/team-plan.ts';

const scoped = [
  task('backend', 'pass', ['backend/', 'shared/']),
  task('web', 'pass', ['shared/', 'web/']),
  task('docs', 'pass', ['docs/']),
  task('always'),
];

test('a refused plan admission keeps omissions even when the adapter drops a layout path', async (t) => {
  const f = fixture(t, project(scoped), { 'web/page': 'x' });
  const clean = await f.verify('plan');
  assert.equal(clean.outcome, 'planned');
  assert.deepEqual(clean.skippedCommands, ['backend', 'docs'].map(omitted));
  const result = await f.verify('plan', f.base, () => async (request) => {
    const answer = await adapter(request);
    if (parseStackRequest(request.input).operation !== 'layout') return answer;
    const response = JSON.parse(answer.stdout);
    response.output.classes = [];
    return { ...answer, stdout: JSON.stringify(response) };
  });
  assert.partialDeepStrictEqual(result, { stage: 'admission', reason: 'layout_incomplete' });
  assert.deepEqual(result.skippedCommands, ['backend', 'docs'].map(omitted));
  assert.deepEqual(f.starts(), []);
});

test('dirty_tree at run admission keeps omitted commands without counting unstarted commands', async (t) => {
  const f = fixture(t, project(scoped), { 'web/page': 'x' });
  writeFileSync(join(f.repository, 'web/page'), 'dirty');
  const result = await f.check();
  assert.equal(result.reason, 'dirty_tree', JSON.stringify(result));
  assert.deepEqual(result.skippedCommands, ['backend', 'docs'].map(skipped));
  assert.equal(result.remaining, undefined);
  assert.deepEqual(f.starts(), []);
});

for (const [path, missing] of [
  ['web/page', ['backend', 'docs']],
  ['shared/lib', ['docs']],
  ['uncovered', []],
  [file, []],
  ['workflow_dispatch', []],
] as const) {
  test('path selection in JSON and summary for ' + path, async (t) => {
    const manual = path === 'workflow_dispatch';
    const config = project(scoped);
    const changes =
      path === file
        ? { [file]: JSON.stringify(config, null, 2) }
        : { [manual ? 'web/page' : path]: 'change' };
    const f = fixture(t, config, changes);
    const result = manual ? await f.check({}, { GITHUB_EVENT_NAME: path }) : await f.check();
    assert.equal(result.outcome, 'passed', JSON.stringify(result));
    const expected = scoped
      .map((cmd) => cmd.name)
      .filter((name) => !missing.some((skip) => skip === name));
    const runs = path === file ? [...expected, ...expected] : expected;
    assert.deepEqual(f.starts().sort(), runs.sort());
    assert.deepEqual(result.skippedCommands, missing.length ? missing.map(skipped) : undefined);
    assert.equal(f.text().includes('No changed path matched'), missing.length > 0);
    for (const name of missing)
      assert.ok(f.text().includes(name + ', rules of main: ' + omitted(name).reason));
    for (const name of expected) assert.ok(f.text().includes(name + ', rules of main: passed'));
  });
}
