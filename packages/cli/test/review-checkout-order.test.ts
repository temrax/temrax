// What `temrax review run` names as the next step when the demanded roles are reviewed in any order.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, LUNA } from './support/review-answers.ts';
import { reviewCheckout } from './support/review-checkout.ts';
import { API_MODEL, CONFIG } from './support/review-platform.ts';
import { MODEL } from './support/world.ts';

test('the next step names no role whose review is there, in whatever order they were made', async (t) => {
  const roles = ['alpha', 'beta', 'gamma'];
  const c = reviewCheckout(t, {
    ...CONFIG,
    router: {
      ...CONFIG.router,
      assignments: roles.map((role) => ({ role, profiles: ['sol', 'luna'] })),
    },
    models: [...CONFIG.models, LUNA],
    review: {
      familyPolicy: roles.map((role) => ({
        role,
        policy: role === 'alpha' ? 'any' : 'other-family',
      })),
      rounds: 4,
      required: roles.map((role) => ({ role, paths: 'repository' })),
    },
  });
  const writer = c.session('claude-code', MODEL);
  c.api.answer = APPROVE;
  c.api.model = null;
  /** Reviews these roles one after the other. The last call names none and has to choose its own. */
  const last = async (order: readonly string[], ...options: string[]) => {
    for (const role of order.slice(0, -1))
      assert.equal((await c.review(writer, 'run', '--role', role)).exit, EXIT.passed, role);
    const { exit, line } = await c.review(writer, 'run', ...options);
    assert.deepEqual([exit, line.role, line.status], [EXIT.passed, order.at(-1), 'written']);
    return line.hint as string;
  };
  const again = (role: string) => `Run temrax review run again for the role "${role}".`;
  const done = 'Every review this change needs is there. Run temrax deliver.';
  assert.equal(await last(['beta', 'alpha']), again('gamma') + ' 1 review round used, 3 left.');
  assert.equal(await last(['gamma']), done + ' 1 review round used, 3 left.');
  let count = 0;
  const change = () => c.push({ 'example.ts': `export const example = ${100 + count++};\n` });
  change();
  // A profile that this call names is for its own review, not for the ones that are there.
  assert.equal(
    await last(['gamma', 'beta', 'alpha'], '--profile', 'luna'),
    done + ' 2 review rounds used, 2 left.',
  );
  // A review of an earlier state is missing again, and so is one by a family that has written since.
  change();
  assert.equal(await last(['alpha']), again('beta') + ' 3 review rounds used, 1 left.');
  change();
  for (const role of ['beta', 'gamma']) await c.review(writer, 'run', '--role', role);
  await c.mark(c.session('codex', API_MODEL));
  assert.equal(await last(['alpha']), again('beta') + ' 4 review rounds used, 0 left.');
  assert.equal((await c.review(writer)).line.refusal, 'profile_not_eligible');
});
