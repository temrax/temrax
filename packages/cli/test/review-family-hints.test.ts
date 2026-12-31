import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { correctionWarning, notAssigned } from '../src/review.ts';

const claude = {
  id: 'opus',
  provider: 'anthropic',
  family: 'claude',
  model: 'claude-opus-5-6',
  effort: 'high',
};
const gpt = { id: 'sol', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' };
const role = 'code-review';
const project = {
  schemaVersion: 10,
  models: [claude, gpt],
  router: { assignments: [{ role, profiles: ['opus', 'sol'] }] },
  review: {
    required: [{ role, paths: 'repository' }],
    familyPolicy: [{ role, policy: 'other-family' }],
  },
} as const;
const config = resolveConfig({ project: JSON.stringify(project) });
const authors = project.models.map(({ family, model }) => ({
  kind: 'author' as const,
  family,
  model,
}));
const known = {
  from: 'sessions' as const,
  authors: { candidate: 'a'.repeat(40), entries: authors },
};
const skipped = [
  { profile: 'opus', cause: 'family_shared' },
  { profile: 'sol', cause: 'family_shared' },
];
const original =
  'No model of this role may review the change, because each one, or one of its family, wrote in it. temrax agents shows the models. If a session under "authors" wrote nothing, name the writers with --author <family>.';
const codex = { CODEX_THREAD_ID: '00000000-0000-4000-8000-000000000001' };
const writer = authors.slice(0, 1);

test('a refusal for shared families explains how to add a reviewer and leaves self-review to the user', () => {
  const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped } };
  const answer = notAssigned(reason, known);
  assert.equal(answer.reason, reason);
  assert.equal(
    answer.hint,
    'Every model that may review wrote in this change, or one of its family did. Add a reviewer of a provider that did not, on the page Agents of "temrax ui" or with "temrax agents set". It takes effect once it is on the default branch. Only the user decides whether a family may review its own work. If a session under "authors" wrote nothing, name the writers with --author <family>.',
  );
  assert.ok(!('hint' in notAssigned(reason, known, false)));
});

test('only the known caller who would leave no reviewer gets the correction warning', () => {
  const warning =
    'Corrections by gpt leave no reviewer, so let claude make them or add a reviewer.';
  assert.equal(correctionWarning(config, role, writer, codex, null), warning);
  assert.equal(correctionWarning(config, role, writer, {}, 'openai'), warning);
  assert.equal(correctionWarning(config, role, writer, {}, null), '');
  assert.equal(correctionWarning(config, role, writer, codex, 'anthropic'), '');
  const claudeSession = { CLAUDE_CODE_SESSION_ID: codex.CODEX_THREAD_ID };
  assert.equal(correctionWarning(config, role, writer, claudeSession, null), '');
  assert.equal(correctionWarning(config, role, writer, { ...claudeSession, ...codex }, null), '');
});

test('a mixed or empty skip list keeps the existing hint', () => {
  for (const list of [[skipped[0], { profile: 'sol', cause: 'model_shared' }], [], undefined]) {
    const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped: list } };
    assert.equal(notAssigned(reason, known).hint, original);
  }
});

test('a correction can switch from an author list to the general list with a third provider', () => {
  const neon = {
    id: 'neon',
    provider: 'google',
    family: 'gemini',
    model: 'gemini-4-neon',
    effort: 'high',
  };
  const own = resolveConfig({
    project: JSON.stringify({
      ...project,
      models: [...project.models, neon],
      router: { assignments: [{ role, profiles: ['neon'] }] },
      review: { ...project.review, writtenBy: [{ role, family: 'claude', profiles: ['sol'] }] },
    }),
  });
  assert.equal(correctionWarning(own, role, writer, codex, null), '');
});
