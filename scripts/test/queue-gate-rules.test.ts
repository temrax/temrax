// The accepted rule sets of `main` (scripts/ci/queue-rules.ts): S0 and S1, chosen by the stage plan
// record `queue-gate`, for admission and audit. Invented answers only.
import assert from 'node:assert/strict';
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { PlanRefused, plan, type PlanSources } from '../ci/plan.ts';
import {
  REQUIRED_WORKFLOW,
  auditRepair,
  queueRunsLinux,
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
const REDIRECT = withWorkflows({ ...S1_ENTRY, ref: 'refs/heads/repair', sha: REPAIR });

const context = (stage: QueueContext['stage']): QueueContext => ({
  repositoryId: REPOSITORY_ID,
  stage,
});

test('sets: observing accepts S0 and S1, required only S1, for admission and audit alike', () => {
  assert.equal(queueProblem(S0, context('observing')), undefined);
  assert.equal(queueProblem(S1, context('observing')), undefined);
  assert.equal(queueProblem(S1_NULL_SHA, context('observing')), undefined);
  assert.equal(queueProblem(S1, context('required')), undefined);
  assert.match(queueProblem(S0, context('required')) ?? '', /although the queue gate is required/);
});

test('sets: any other workflows rule is refused, as today', () => {
  const refused: unknown[] = [
    withWorkflows(),
    withWorkflows(S1_ENTRY, S1_ENTRY),
    withWorkflows({ ...S1_ENTRY, repository_id: REPOSITORY_ID + 1 }),
    withWorkflows({ ...S1_ENTRY, path: '.github/workflows/other.yml' }),
    withWorkflows({ ...S1_ENTRY, ref: 'refs/heads/other' }),
    REDIRECT,
    withWorkflows({ ...S1_ENTRY, sha: REPAIR }),
    withWorkflows({ ...S1_ENTRY, sha: 'short' }),
    withWorkflows({ ...S1_ENTRY, extra: true }),
    [...S1, S1.at(-1)],
    [...BASE_RULES, { type: 'workflows', parameters: {} }],
  ];
  for (const rules of refused)
    for (const stage of ['observing', 'required'] as const)
      assert.notEqual(queueProblem(rules, context(stage)), undefined, JSON.stringify(rules));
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
    assert.match(queueProblem(rules, context('observing')) ?? '', /not bound to GitHub Actions/);
  assert.equal(queueProblem(S0, context('observing')), undefined);
});

test('stage: the last queue-gate record of the stage plan; none is observing; another form throws', () => {
  const config = (...stages: unknown[]) =>
    JSON.stringify({ schemaVersion: 9, delivery: { stages } });
  assert.equal(queueGateStage('{"schemaVersion":1}'), 'observing');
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
      base: { ref: 'main', sha: 'c'.repeat(40) },
    }),
    changedPaths: async () => [],
    baseConfiguration: () => '{}',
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
          base: { ref: 'main', sha: 'c'.repeat(40) },
        },
      },
    },
    sources,
  );
}

test('admission reads the stage at the commit it checks: required refuses S0, its observing twin admits', async () => {
  const required = JSON.stringify({
    schemaVersion: 9,
    delivery: { stages: [{ component: 'queue-gate', stage: 'required' }] },
  });
  await assert.rejects(admission(required, S0), PlanRefused);
  assert.equal((await admission(required, S1)).admission?.admitted, true);
  await assert.rejects(admission(required, REDIRECT), PlanRefused);
  const current = JSON.stringify({ ...JSON.parse(required), schemaVersion: 10 });
  assert.equal(queueGateStage(current), 'required');
  assert.equal(queueRunsLinux(current, ['a.ts']), queueRunsLinux(required, ['a.ts']));
  await assert.rejects(admission(current, S0), PlanRefused);
  assert.equal((await admission(current, S1)).admission?.admitted, true);
  for (const schemaVersion of [undefined, 0, 11, 5.5, '6', null]) {
    const config = JSON.stringify({ schemaVersion, delivery: { stages: [] } });
    await assert.rejects(admission(config, S0), PlanRefused);
    assert.throws(() => queueGateStage(config));
    assert.throws(() => queueRunsLinux(config, ['a.ts']));
  }
  assert.equal((await admission('{"schemaVersion":1}', S0)).admission?.admitted, true);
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
    baseConfiguration: () => '{}',
    tree: () => ({ files: [], read: () => '{}' }),
  };
  const event = {
    pull_request: {
      number: 7,
      draft: false,
      head: { sha: 'b'.repeat(40) },
      base: { ref: 'main', sha: 'c'.repeat(40) },
    },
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

test('the push audit names only a repair under the preceding single-user base', () => {
  function marked(mode: string, paths: string, entry: string | null = '') {
    return auditRepair((args) => {
      if (args[0] === 'diff-tree') {
        assert.deepEqual(args, [
          'diff-tree',
          '--no-commit-id',
          '--no-renames',
          '--name-only',
          '-r',
          '-z',
          'HEAD',
          '--',
        ]);
        return paths;
      }
      if (args[0] === 'ls-tree') {
        assert.deepEqual(args, [
          'ls-tree',
          '-z',
          REPAIR,
          '--',
          'packages/cli/src/gate-queue-run.ts',
        ]);
        if (entry === null) throw Error('lookup failed');
        return entry;
      }
      if (args[0] === 'rev-list') return REPAIR;
      if (args[1] === 'HEAD^1:temrax.pin.json')
        return JSON.stringify({ schemaVersion: 2, commit: REPAIR });
      assert.deepEqual(args, ['show', 'HEAD^1:temrax.config.json']);
      return JSON.stringify({ schemaVersion: 9, operation: { mode } });
    });
  }
  const pin = 'temrax.pin.json\0';
  assert.equal(marked('single-user', pin), true);
  assert.equal(
    marked('single-user', pin, '100644 blob ' + REPAIR + '\tpackages/cli/src/gate-queue-run.ts\0'),
    false,
  );
  assert.throws(() => marked('single-user', pin, null), /lookup failed/);
  assert.equal(marked('team', pin), false);
  assert.equal(marked('single-user', pin + 'packages/tool.ts\0'), false);
  assert.equal(marked('single-user', ''), false);
});

test('a changed repair classifier cannot pass Linux work back to a skipped verifier', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'queue-repair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'ci'));
  mkdirSync(join(root, 'queue-gate/v5'), { recursive: true });
  for (const file of ['queue-rules.ts', 'exact-json.ts'])
    copyFileSync(new URL(`../ci/${file}`, import.meta.url), join(root, 'ci', file));

  cpSync(new URL('../queue-gate/v5/', import.meta.url), join(root, 'queue-gate/v5'), {
    recursive: true,
  });
  // The base accepts this repair. The candidate no longer recognizes it.
  writeFileSync(
    join(root, 'queue-gate/v5/repair.ts'),
    'export function queueEntry(){} export function repairOnly() { return false }\n',
  );
  const candidate: typeof import('../ci/queue-rules.ts') = await import(
    pathToFileURL(join(root, 'ci/queue-rules.ts')).href
  );
  const base = JSON.stringify({
    schemaVersion: 9,
    operation: { mode: 'single-user' },
    delivery: {
      stages: ['verify', 'queue-gate'].map((component) => ({ component, stage: 'required' })),
    },
  });
  const repair = ['scripts/queue-gate/v5/repair.ts', REQUIRED_WORKFLOW];
  assert.equal(candidate.queueRunsLinux(base, repair), false);
  assert.equal(candidate.queueRunsLinux(base, [...repair, 'packages/toy/src/change.ts']), true);
});
