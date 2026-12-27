import assert from 'node:assert/strict';
import test from 'node:test';
import { qaBaseMoved, qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import { configOf, received, roleResult } from './support/world.ts';

const rules = {
  version: 8,
  required: [{ role: 'review', paths: ['src/'] }],
  extra: { qa: { required: [{ role: 'qa', paths: ['tests/'] }] } },
} as const;
const config = configOf(rules);
const app = 'tests/app.test.ts';
const py = 'tests/test_py.py';
const fixture = "import './fixture.ts';";
const check = 'def test_value(): assert True\n';

for (const [file, edit, moved, expected] of [
  [app, fixture, 'tests/fixture.ts', ['stale', true]],
  [app, fixture, 'tests/other.ts', ['effective', false]],
  [py, check, 'tests/conftest.py', ['stale', true]],
  [py, check, 'tests/other/conftest.py', ['effective', false]],
  [app, 'import(name);', 'tests/fixture.ts', ['stale', true]],
  [app, "import '../lib/fixture.ts';", 'lib/fixture.ts', ['effective', false]],
  [app, "import '../src/fixture.ts';", 'src/fixture.ts', ['stale', true]],
] as const) {
  test(`QA ${expected[0]} for ${edit.trim()} when main edits ${moved}`, async (t) => {
    const repo = gateRepository(t, {
      config: rules,
      baseFiles: { [file]: '', [moved]: 'value = 1\n' },
      delivery: { [file]: edit },
    });
    const plan = received(roleResult({ base: repo.base, head: repo.base }));
    const base = repo.commitOn(repo.base, { [moved]: 'value = 2\n' });
    const subject = { base, head: repo.head };
    const [entry] = await qaResults(repo.git, subject, config, plan.record.binding.request, [plan]);
    const stop = await qaBaseMoved(repo.git, subject, repo.base, config);
    assert.deepEqual([entry?.validity.status, stop], expected);
  });
}

for (const [moved, expected] of [
  ['conftest.py', ['stale', true]],
  ['tests/conftest.py', ['stale', true]],
  ['tests/other/conftest.py', ['effective', false]],
  ['tests/helper.py', ['effective', false]],
] as const) {
  test('QA-only Python caller under tests/unit when main edits ' + moved, async (t) => {
    const caller = 'tests/unit/test_app.py';
    const narrow = {
      ...rules,
      extra: { qa: { required: [{ role: 'qa', paths: ['tests/unit/'] }] } },
    } as const;
    const config = configOf(narrow);
    const repo = gateRepository(t, {
      config: narrow,
      baseFiles: { [moved]: 'value = 1\n' },
      delivery: { [caller]: check },
    });
    const plan = received(roleResult({ base: repo.base, head: repo.base }));
    const base = repo.commitOn(repo.base, { [moved]: 'value = 2\n' });
    for (const head of [repo.head, repo.commitOn(base, { [caller]: check })]) {
      const [answer] = await qaResults(
        repo.git,
        { base, head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.deepEqual(
        [answer?.validity.status, await qaBaseMoved(repo.git, { base, head }, repo.base, config)],
        expected,
      );
    }
  });
}
