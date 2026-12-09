// The accepted rule sets of `main` (scripts/ci/queue-rules.ts): S0 and S1, chosen by the stage plan
// record `queue-gate`, and the repaired state; admission and `main-audit`. Invented answers only.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PlanRefused, plan, type PlanSources } from '../ci/plan.ts';
import {
  REQUIRED_WORKFLOW,
  queueGateStage,
  queueProblem,
  type QueueContext,
} from '../ci/queue-rules.ts';

const REPOSITORY_ID = 1101;
const REPAIR = 'a'.repeat(40);

const BASE_RULES = [
  { type: 'pull_request', parameters: {}, ruleset_source_type: 'Repository' },
  { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
  },
];

function withWorkflows(...entries: Record<string, unknown>[]): unknown[] {
  return [
    ...BASE_RULES,
    {
      type: 'workflows',
      parameters: { do_not_enforce_on_create: false, workflows: entries },
      ruleset_source_type: 'Organization',
    },
  ];
}

const S1_ENTRY = { repository_id: REPOSITORY_ID, path: REQUIRED_WORKFLOW, ref: 'refs/heads/main' };
const S0 = BASE_RULES;
const S1 = withWorkflows(S1_ENTRY);
const S1_NULL_SHA = withWorkflows({ ...S1_ENTRY, sha: null });
const REPAIRED = withWorkflows({ ...S1_ENTRY, ref: 'refs/heads/repair', sha: REPAIR });

const context = (stage: QueueContext['stage'], use: QueueContext['use']): QueueContext => ({
  repositoryId: REPOSITORY_ID,
  stage,
  use,
});

test('sets: observing accepts S0 and S1, required only S1, for admission and audit alike', () => {
  for (const use of ['admission', 'audit'] as const) {
    assert.equal(queueProblem(S0, context('observing', use)), undefined);
    assert.equal(queueProblem(S1, context('observing', use)), undefined);
    assert.equal(queueProblem(S1_NULL_SHA, context('observing', use)), undefined);
    assert.equal(queueProblem(S1, context('required', use)), undefined);
    assert.match(
      queueProblem(S0, context('required', use)) ?? '',
      /although the queue gate is required/,
    );
  }
});

test('sets: the repaired state is admitted in every stage and is a finding of the audit', () => {
  for (const stage of ['observing', 'required'] as const) {
    assert.equal(queueProblem(REPAIRED, context(stage, 'admission')), undefined);
    assert.match(
      queueProblem(REPAIRED, context(stage, 'audit')) ?? '',
      /pinned to a repair commit/,
    );
  }
});

test('sets: any other workflows rule is refused, as today', () => {
  const refused: unknown[] = [
    withWorkflows(),
    withWorkflows(S1_ENTRY, S1_ENTRY),
    withWorkflows({ ...S1_ENTRY, repository_id: REPOSITORY_ID + 1 }),
    withWorkflows({ ...S1_ENTRY, path: '.github/workflows/queue-gate-shadow.yml' }),
    withWorkflows({ ...S1_ENTRY, ref: 'refs/heads/other' }),
    withWorkflows({ ...S1_ENTRY, sha: 'short' }),
    withWorkflows({ ...S1_ENTRY, extra: true }),
    [...S1, S1.at(-1)],
    [...BASE_RULES, { type: 'workflows', parameters: {} }],
  ];
  for (const rules of refused)
    for (const stage of ['observing', 'required'] as const)
      assert.notEqual(
        queueProblem(rules, context(stage, 'admission')),
        undefined,
        JSON.stringify(rules),
      );
});

test('sets: ci-gate must be bound to GitHub Actions; its twin is', () => {
  const unbound = [
    BASE_RULES[0],
    BASE_RULES[1],
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'ci-gate' }] },
    },
  ];
  const otherApp = [
    BASE_RULES[0],
    BASE_RULES[1],
    {
      type: 'required_status_checks',
      parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 1 }] },
    },
  ];
  for (const rules of [unbound, otherApp])
    assert.match(
      queueProblem(rules, context('observing', 'audit')) ?? '',
      /not bound to GitHub Actions/,
    );
  assert.equal(queueProblem(S0, context('observing', 'audit')), undefined);
});

test('stage: the last queue-gate record of the stage plan; none is observing; another form throws', () => {
  const config = (...stages: unknown[]) => JSON.stringify({ delivery: { stages } });
  assert.equal(queueGateStage('{}'), 'observing');
  assert.equal(queueGateStage(config()), 'observing');
  assert.equal(queueGateStage(config({ component: 'gate', stage: 'required' })), 'observing');
  assert.equal(queueGateStage(config({ component: 'queue-gate', stage: 'required' })), 'required');
  assert.equal(
    queueGateStage(
      config(
        { component: 'queue-gate', stage: 'required' },
        { component: 'queue-gate', stage: 'observing' },
      ),
    ),
    'observing',
  );
  for (const text of [
    '',
    '[]',
    '{"delivery": []}',
    config('x'),
    config({ component: 'queue-gate', stage: 'off' }),
    // A key given twice is ambiguous, whichever value JSON.parse would keep.
    '{"delivery": {"stages": [{"component": "queue-gate", "stage": "required", "stage": "observing"}]}}',
    '{"delivery": {"stages": []}, "delivery": {}}',
  ])
    assert.throws(() => queueGateStage(text), Error, text);
});

/** A pull request admission whose tree holds the configuration `config`. */
async function admission(config: string | undefined, rules: unknown) {
  const sources: PlanSources = {
    rulesOfMain: async () => rules,
    pullRequest: async (number) => ({
      number,
      state: 'open',
      draft: false,
      head: { sha: 'b'.repeat(40) },
      base: { ref: 'main' },
    }),
    changedPaths: async () => undefined,
    tree: () => ({
      files: [],
      read: (file) => {
        if (file === 'temrax.config.json' && config !== undefined) return config;
        throw new Error(`no ${file}`);
      },
    }),
  };
  return plan(
    {
      eventName: 'pull_request',
      sha: 'a'.repeat(40),
      repositoryId: REPOSITORY_ID,
      event: {
        pull_request: {
          number: 7,
          draft: false,
          head: { sha: 'b'.repeat(40) },
          base: { ref: 'main' },
        },
      },
    },
    sources,
  );
}

test('admission reads the stage at the commit it checks: required refuses S0, its observing twin admits', async () => {
  const required = JSON.stringify({
    delivery: { stages: [{ component: 'queue-gate', stage: 'required' }] },
  });
  await assert.rejects(admission(required, S0), PlanRefused);
  assert.equal((await admission(required, S1)).admission?.admitted, true);
  assert.equal((await admission(required, REPAIRED)).admission?.admitted, true);
  assert.equal((await admission('{}', S0)).admission?.admitted, true);
  await assert.rejects(admission(undefined, S0), PlanRefused);
  await assert.rejects(admission('not json', S0), PlanRefused);
  // A doubled stage that JSON.parse would read as observing refuses instead of admitting S0.
  const doubled =
    '{"delivery": {"stages": [{"component": "queue-gate", "stage": "required", "stage": "observing"}]}}';
  await assert.rejects(admission(doubled, S0), PlanRefused);
});

test('admission without the repository ID admits nothing; a merge group needs none', async () => {
  const sources: PlanSources = {
    rulesOfMain: async () => S0,
    pullRequest: async () => assert.fail('nothing is read without the repository ID'),
    changedPaths: async () => undefined,
    tree: () => ({ files: [], read: () => '{}' }),
  };
  const event = {
    pull_request: { number: 7, draft: false, head: { sha: 'b'.repeat(40) }, base: { ref: 'main' } },
  };
  await assert.rejects(
    plan({ eventName: 'pull_request', sha: 'a'.repeat(40), event }, sources),
    /GITHUB_REPOSITORY_ID is not set/,
  );
  const group = await plan(
    {
      eventName: 'merge_group',
      sha: 'a'.repeat(40),
      event: {
        merge_group: {
          head_sha: 'a'.repeat(40),
          base_sha: 'c'.repeat(40),
          base_ref: 'refs/heads/main',
        },
      },
    },
    sources,
  );
  assert.equal(group.event, 'merge_group');
});
