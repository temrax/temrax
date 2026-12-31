import assert from 'node:assert/strict';
import test from 'node:test';
import { fromVersion5, resolveConfig } from '@temrax/core/config';
import { judgeEntries, resolveRole } from '@temrax/review';
import { applyAgentEdits } from '../src/agents/set.ts';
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

test('when both families wrote, the hint keeps the existing reviewers and leaves any weakening to the user', () => {
  const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped } };
  const answer = notAssigned(reason, known, config);
  assert.equal(answer.reason, reason);
  assert.equal(
    answer.hint,
    'Every model that may review wrote in this change, or one of its family did. Add a reviewer from a third provider with temrax agents set --agent code-review --models "claude-opus-5-6:high,gpt-6.1-sol:xhigh,gemini-4-neon:high" (effective on the default branch). ' +
      'Before setting this role\'s policy to "any" in review.familyPolicy, ask the user whether to allow self-review. ' +
      'If a session under "authors" wrote nothing, name the writers with --author <family>.',
  );
  assert.ok(!('hint' in notAssigned(reason, known, config, false)));
});

test('the proposed list gives the third provider the review after the correction', () => {
  const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped } };
  const hint = notAssigned(reason, known, config).hint!;
  const models = /--models "([^"]+)"/u.exec(hint)![1]!.split(',');
  const edited = applyAgentEdits(project, config, [
    { agent: role, client: null, remove: false, callerModel: false, models },
  ]);
  const three = resolveConfig({ project: JSON.stringify(edited) });
  assert.ok(fromVersion5(three));
  const resolved = resolveRole(three, role);
  assert.ok(!('status' in resolved));
  const { eligible } = judgeEntries({
    entries: resolved.listFor(authors).entries,
    policy: resolved.policy,
    familyMode: three.review.familyMode,
    authors,
    firstReview: null,
  });
  assert.deepEqual(
    eligible.map(({ profile }) => profile.provider),
    ['google'],
  );
  assert.equal(correctionWarning(three, role, writer, codex, null), '');

  const all = {
    ...known,
    authors: {
      ...known.authors,
      entries: [...authors, { kind: 'author' as const, family: 'gemini', model: 'gemini-4-neon' }],
    },
  };
  const allSkipped = resolved
    .listFor(all.authors.entries)
    .entries.map(({ id }) => ({ profile: id, cause: 'family_shared' }));
  const blocked = notAssigned({ ...reason, detail: { role, skipped: allSkipped } }, all, three);
  assert.match(blocked.hint!, /Every supported provider.*ask the user/u);
  assert.doesNotMatch(blocked.hint!, /--models/u);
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
    assert.equal(notAssigned(reason, known, config).hint, original);
  }
});

test('with several roles the hint appends to each selected author list in place', () => {
  const second = 'design-review';
  const profiles = ['sol', 'opus'];
  const review = {
    required: [...project.review.required, { role: second, paths: 'repository' }],
    familyPolicy: [...project.review.familyPolicy, { role: second, policy: 'other-family' }],
    writtenBy: [
      { role: second, family: 'claude', profiles },
      { role, family: 'claude', profiles: ['sol'] },
      { role, model: claude.model, profiles },
      { role, family: 'gpt', profiles },
    ],
  };
  const multi = {
    ...project,
    router: { assignments: [...project.router.assignments, { role: second, profiles }] },
    review,
  };
  const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped } };
  const hintFor = (models: readonly object[]) =>
    notAssigned(reason, known, resolveConfig({ project: JSON.stringify({ ...multi, models }) }))
      .hint!;
  const hint = hintFor(project.models);
  const neon = {
    id: 'google-review',
    provider: 'google',
    family: 'gemini',
    model: 'gemini-4-neon',
    effort: 'high',
  };
  assert.ok(hint.includes(`add ${JSON.stringify(neon)} to models`), hint);
  assert.ok(
    hint.includes(
      'append "google-review" to review.writtenBy[2].profiles and review.writtenBy[3].profiles',
    ),
    hint,
  );
  assert.match(hint, /temrax\.config\.json.*default branch.*ask the user/u);
  assert.doesNotMatch(hint, /temrax agents|writtenBy\[[01]\]/u);
  const existing = hintFor([...project.models, { ...neon, id: 'neon' }]);
  assert.match(existing, /append "neon" to review\.writtenBy\[2\]\.profiles/u);
  assert.doesNotMatch(existing, /to models/u);
  const taken = hintFor([...project.models, { ...neon, effort: 'low' }]);
  assert.match(taken, /"id":"google-review-2".*append "google-review-2"/u);

  const edited = resolveConfig({
    project: JSON.stringify({
      ...multi,
      models: [...project.models, neon],
      review: {
        ...review,
        writtenBy: review.writtenBy.map((row, index) =>
          index === 2 || index === 3 ? { ...row, profiles: [...row.profiles, neon.id] } : row,
        ),
      },
    }),
  });
  assert.ok(fromVersion5(edited));
  const resolved = resolveRole(edited, role);
  assert.ok(!('status' in resolved));
  assert.deepEqual(
    resolved.listFor(authors).entries.map(({ id }) => id),
    ['sol', 'opus', 'google-review'],
  );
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
  const withHelper = {
    ...known,
    authors: {
      ...known.authors,
      entries: [...writer, { ...authors[1]!, kind: 'co-author' as const }],
    },
  };
  const reason = { code: 'no_eligible_profile' as const, detail: { role, skipped: [skipped[1]] } };
  assert.match(
    notAssigned(reason, withHelper, own).hint!,
    /temrax agents review --written-by anthropic --by "gpt-6\.1-sol:xhigh,gemini-4-neon:high"/u,
  );
});
