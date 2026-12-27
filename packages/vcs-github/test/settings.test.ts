// The narrow `doctor` check of a GitHub repository's settings, from recorded API answers: the
// configured settings pass, and each problem is an error beside its passing twin. Every call is a
// GET of a known path; no live call.
import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeQueueSettings, PlatformUnavailable, readQueueSettings } from '../src/index.ts';
import type { QueueSettingsReport } from '../src/index.ts';
import {
  configured,
  failed,
  fakeGh,
  mergeQueueRule,
  ok,
  ORG_RULESET,
  PATHS,
  pullRequestRule,
  REPO_RULESET,
  repositoryAnswer,
  REPOSITORY_ID,
  repositoryRules,
  rulesAnswer,
  rulesetAnswer,
  statusChecksRule,
  workflowsRule,
} from './support/settings-answers.ts';
import type { Answer } from './support/settings-answers.ts';

async function judged(changes: Record<string, Answer> = {}): Promise<QueueSettingsReport> {
  const answers = configured();
  for (const [path, answer] of Object.entries(changes)) answers.set(path, answer);
  const gh = fakeGh(answers);
  return readQueueSettings({ repository: 'temrax/temrax', runner: gh.runner });
}

const codes = (report: QueueSettingsReport) => report.problems.map((problem) => problem.code);

test('Enterprise does not identify the Actions app by its public number', async () => {
  const host = 'org.ghe.com';
  const gh = fakeGh(configured(), host);
  const report = await readQueueSettings({ host, repository: 'temrax/temrax', runner: gh.runner });
  assert.deepEqual(report.problems, []);
  assert.equal(report.actionsApp, 'unknown');
  assert.deepEqual(report.checks, [{ context: 'ci-gate', app: 15368 }]);
  assert.deepEqual(report.notes, []);
});

test('the configured settings pass: one queue, no bypass, no direct path, a bound required workflow', async () => {
  const answers = configured();
  const gh = fakeGh(answers);
  const report = await readQueueSettings({ repository: 'temrax/temrax', runner: gh.runner });
  assert.deepEqual(report, {
    repository: 'temrax/temrax',
    target: 'main',
    problems: [],
    workflows: [
      {
        path: '.github/workflows/queue-gate.yml',
        ref: 'refs/heads/main',
        pin: 'branch',
        ruleset: ORG_RULESET,
      },
    ],
    checks: [{ context: 'ci-gate', app: 15368 }],
    // Information, not an error: the candidate's own workflows can satisfy it.
    notes: [{ code: 'candidate_satisfiable', context: 'ci-gate' }],
    rulesets: [ORG_RULESET, REPO_RULESET],
  });
  // Read only: exactly the four GETs, nothing else.
  assert.deepEqual(
    gh.calls.map((call) => call.at(-1)),
    [PATHS.repository, PATHS.rules, PATHS.ruleset(ORG_RULESET), PATHS.ruleset(REPO_RULESET)],
  );
  for (const call of gh.calls)
    assert.deepEqual(call.slice(0, 5), ['api', '--hostname', 'github.com', '-X', 'GET']);
});

test('a missing merge queue is an error; its twin with the queue passes', async () => {
  const without = repositoryRules().filter((rule) => rule.type !== 'merge_queue');
  const report = await judged({ [PATHS.rules]: ok(rulesAnswer(undefined, without)) });
  assert.deepEqual(report.problems, [{ code: 'queue_missing' }]);
  assert.deepEqual(codes(await judged({ [PATHS.rules]: ok(rulesAnswer()) })), []);
});

test('a direct path into the branch is an error for each missing blocking rule', async () => {
  for (const rule of ['pull_request', 'non_fast_forward', 'deletion'] as const) {
    const without = repositoryRules().filter((entry) => entry.type !== rule);
    const report = await judged({ [PATHS.rules]: ok(rulesAnswer(undefined, without)) });
    assert.deepEqual(report.problems, [{ code: 'direct_path', rule }], rule);
  }
  // The same rule from another ruleset counts as well: the twin passes.
  const moved = repositoryRules().filter((entry) => entry.type !== 'pull_request');
  const report = await judged({
    [PATHS.rules]: ok(rulesAnswer([workflowsRule(), pullRequestRule()], moved)),
  });
  assert.deepEqual(codes(report), []);
});

test('a bypass actor, or a reader who may bypass, is an error; unreadable bypass actors are an error too', async () => {
  const actor = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
  for (const [id, fields, expected] of [
    [REPO_RULESET, { bypass_actors: [actor] }, 'bypass'],
    [ORG_RULESET, { bypass_actors: [actor] }, 'bypass'],
    [REPO_RULESET, { current_user_can_bypass: 'pull_requests_only' }, 'bypass'],
    [ORG_RULESET, { current_user_can_bypass: 'always' }, 'bypass'],
    [REPO_RULESET, { bypass_actors: undefined }, 'bypass_unreadable'],
    [ORG_RULESET, { current_user_can_bypass: undefined }, 'bypass_unreadable'],
  ] as const) {
    const report = await judged({ [PATHS.ruleset(id)]: ok(rulesetAnswer(id, fields)) });
    assert.deepEqual(report.problems, [{ code: expected, ruleset: id }], `${id} ${expected}`);
  }
  // The twin: no actor, and the reader may never bypass.
  const twin = await judged({
    [PATHS.ruleset(REPO_RULESET)]: ok(
      rulesetAnswer(REPO_RULESET, { bypass_actors: [], current_user_can_bypass: 'never' }),
    ),
  });
  assert.deepEqual(codes(twin), []);
});

test('no required workflow is an error; its twin with the workflows rule passes', async () => {
  const report = await judged({ [PATHS.rules]: ok(rulesAnswer([])) });
  assert.deepEqual(report.problems, [
    { code: 'required_workflow_missing', path: '.github/workflows/queue-gate.yml' },
  ]);
  assert.deepEqual(report.workflows, []);
  // Its ruleset is not among the rules of the branch, so it is not read.
  assert.deepEqual(report.rulesets, [REPO_RULESET]);
});

test('a required workflow not bound to its source is an error; a commit pin of this repository passes', async () => {
  const entry = (fields: Record<string, unknown>) => {
    const rule = workflowsRule();
    rule.parameters.workflows = [{ ...rule.parameters.workflows[0], ...fields }];
    return rule;
  };
  for (const [fields, binding] of [
    [{ repository_id: REPOSITORY_ID + 1 }, 'other_repository'],
    [{ ref: 'refs/heads/other' }, 'other_ref'],
    [{ ref: 'main' }, 'other_ref'],
    [{ sha: 'abc123' }, 'commit_malformed'],
    [{ sha: 'A'.repeat(40) }, 'commit_malformed'],
  ] as const) {
    const report = await judged({ [PATHS.rules]: ok(rulesAnswer([entry(fields)])) });
    assert.deepEqual(
      report.problems,
      // The sole entry is not bound, so the gate's workflow is missing as well.
      [
        { code: 'required_workflow_unbound', binding, ruleset: ORG_RULESET },
        { code: 'required_workflow_missing', path: '.github/workflows/queue-gate.yml' },
      ],
      binding,
    );
    assert.deepEqual(report.workflows, []);
  }
  // The twins: a commit pin of this repository, and `sha` null, both bound.
  const pinned = await judged({ [PATHS.rules]: ok(rulesAnswer([entry({ sha: 'a'.repeat(40) })])) });
  assert.deepEqual(codes(pinned), []);
  assert.equal(pinned.workflows[0]!.pin, 'commit');
  const nulled = await judged({ [PATHS.rules]: ok(rulesAnswer([entry({ sha: null })])) });
  assert.equal(nulled.workflows[0]!.pin, 'branch');
});

test('a required status check that names no app is an error; its twin bound to an app passes', async () => {
  const unbound = statusChecksRule();
  unbound.parameters.required_status_checks = [{ context: 'ci-gate' }];
  const rules = repositoryRules().map((rule) =>
    rule.type === 'required_status_checks' ? unbound : rule,
  );
  const report = await judged({ [PATHS.rules]: ok(rulesAnswer(undefined, rules)) });
  assert.deepEqual(report.problems, [{ code: 'check_unbound', context: 'ci-gate' }]);
  assert.deepEqual(report.checks, [{ context: 'ci-gate', app: null }]);
  assert.deepEqual(report.notes, []);
  assert.deepEqual(codes(await judged()), []);
  // Bound to another app: no error and no note; bound to GitHub Actions: a note only.
  const other = statusChecksRule();
  other.parameters.required_status_checks = [{ context: 'ci-gate', integration_id: 15369 }];
  const elsewhere = await judged({
    [PATHS.rules]: ok(
      rulesAnswer(
        undefined,
        repositoryRules().map((rule) => (rule.type === 'required_status_checks' ? other : rule)),
      ),
    ),
  });
  assert.deepEqual([codes(elsewhere), elsewhere.notes], [[], []]);
  assert.deepEqual((await judged()).notes, [{ code: 'candidate_satisfiable', context: 'ci-gate' }]);
});

test('an answer the check cannot read is settings_unreadable, and nothing else is judged', async () => {
  const unreadable = async (changes: Record<string, Answer>) => (await judged(changes)).problems;
  assert.deepEqual(await unreadable({ [PATHS.repository]: failed() }), [
    { code: 'settings_unreadable', read: 'repository' },
  ]);
  assert.deepEqual(await unreadable({ [PATHS.repository]: ok({ id: 'x' }) }), [
    { code: 'settings_unreadable', read: 'repository' },
  ]);
  // Without the name of the default branch no rules are asked for.
  const nameless = { ...repositoryAnswer(), default_branch: undefined };
  assert.deepEqual(await unreadable({ [PATHS.repository]: ok(nameless) }), [
    { code: 'settings_unreadable', read: 'repository' },
  ]);
  assert.deepEqual(await unreadable({ [PATHS.rules]: failed() }), [
    { code: 'settings_unreadable', read: 'rules' },
  ]);
  assert.deepEqual(await unreadable({ [PATHS.rules]: ok({ rules: [] }) }), [
    { code: 'settings_unreadable', read: 'rules' },
  ]);
  // A full page could hide more rules.
  const full = Array.from({ length: 100 }, () => ({
    ...mergeQueueRule(),
    ruleset_id: REPO_RULESET,
  }));
  assert.deepEqual(await unreadable({ [PATHS.rules]: ok(full) }), [
    { code: 'settings_unreadable', read: 'rules' },
  ]);
  assert.deepEqual(await unreadable({ [PATHS.ruleset(ORG_RULESET)]: failed() }), [
    { code: 'settings_unreadable', read: 'ruleset', ruleset: ORG_RULESET },
  ]);
  assert.deepEqual(
    await unreadable({ [PATHS.ruleset(ORG_RULESET)]: ok(rulesetAnswer(REPO_RULESET)) }),
    [{ code: 'settings_unreadable', read: 'ruleset', ruleset: ORG_RULESET }],
  );
  // A duplicated key or a malformed text is no answer.
  const duplicated = `{"id":${REPOSITORY_ID},"id":${REPOSITORY_ID}}`;
  assert.deepEqual(await unreadable({ [PATHS.repository]: { exit: 0, text: duplicated } }), [
    { code: 'settings_unreadable', read: 'repository' },
  ]);
  assert.deepEqual(await unreadable({ [PATHS.rules]: { exit: 0, text: '[{' } }), [
    { code: 'settings_unreadable', read: 'rules' },
  ]);
  // A required status check or workflow entry of another shape.
  const odd = statusChecksRule();
  odd.parameters.required_status_checks = [{ context: 'ci-gate', integration_id: 'x' }];
  assert.deepEqual(
    await unreadable({
      [PATHS.rules]: ok(rulesAnswer(undefined, [...repositoryRules().slice(0, 3), odd])),
    }),
    [{ code: 'settings_unreadable', read: 'rules' }],
  );
});

test('a call that does not complete throws; several problems are all reported in order', async () => {
  await assert.rejects(
    judged({ [PATHS.rules]: { exit: null, text: '' } }),
    (error: unknown) => error instanceof PlatformUnavailable,
  );
  const bare = judgeQueueSettings(
    {
      repository: repositoryAnswer(),
      rules: [{ type: 'non_fast_forward', ruleset_id: REPO_RULESET }],
      rulesets: new Map([[REPO_RULESET, rulesetAnswer(REPO_RULESET, { bypass_actors: [{}] })]]),
    },
    'temrax/temrax',
    'main',
  );
  assert.deepEqual(codes(bare), [
    'queue_missing',
    'direct_path',
    'direct_path',
    'bypass',
    'required_workflow_missing',
  ]);
});

test('another required workflow does not stand in for the gate: its path alone is an error, beside the gate it passes', async () => {
  const at = (...paths: string[]) => {
    const rule = workflowsRule();
    rule.parameters.workflows = paths.map((path) => ({ ...rule.parameters.workflows[0], path }));
    return rule;
  };
  const other = await judged({ [PATHS.rules]: ok(rulesAnswer([at('.github/workflows/ci.yml')])) });
  assert.deepEqual(other.problems, [
    { code: 'required_workflow_missing', path: '.github/workflows/queue-gate.yml' },
  ]);
  assert.deepEqual(
    other.workflows.map((entry) => entry.path),
    ['.github/workflows/ci.yml'],
  );
  const both = await judged({
    [PATHS.rules]: ok(
      rulesAnswer([at('.github/workflows/ci.yml', '.github/workflows/queue-gate.yml')]),
    ),
  });
  assert.deepEqual(codes(both), []);
  // The gate's path is an option of the read.
  const answers = configured();
  answers.set(PATHS.rules, ok(rulesAnswer([at('.github/workflows/gate.yml')])));
  const named = await readQueueSettings({
    repository: 'temrax/temrax',
    workflow: '.github/workflows/gate.yml',
    runner: fakeGh(answers).runner,
  });
  assert.deepEqual(codes(named), []);
});

test('a workflows rule that exempts the creation of the branch is an error; its twin passes; another value is unreadable', async () => {
  const exempting = (value: unknown) => {
    const rule = workflowsRule() as Record<string, unknown> & {
      parameters: Record<string, unknown>;
    };
    rule.parameters.do_not_enforce_on_create = value;
    return rule;
  };
  const exempt = await judged({ [PATHS.rules]: ok(rulesAnswer([exempting(true)])) });
  assert.deepEqual(exempt.problems, [{ code: 'required_workflow_exempt', ruleset: ORG_RULESET }]);
  assert.deepEqual(codes(await judged({ [PATHS.rules]: ok(rulesAnswer([exempting(false)])) })), []);
  for (const value of ['true', 1, null, undefined])
    assert.deepEqual(
      (await judged({ [PATHS.rules]: ok(rulesAnswer([exempting(value)])) })).problems,
      [{ code: 'settings_unreadable', read: 'rules' }],
      String(value),
    );
});

test('a judged rule in another shape is unreadable, never a pass; each well-formed twin passes', async () => {
  const shaped = (type: string, change: (rule: Record<string, unknown>) => void) =>
    repositoryRules().map((rule) => {
      if (rule.type !== type) return rule;
      const copy: Record<string, unknown> = { ...rule };
      change(copy);
      return copy;
    });
  for (const [type, change] of [
    ['merge_queue', (rule: Record<string, unknown>) => delete rule.parameters],
    ['merge_queue', (rule: Record<string, unknown>) => (rule.parameters = null)],
    ['pull_request', (rule: Record<string, unknown>) => (rule.parameters = 'squash')],
    ['required_status_checks', (rule: Record<string, unknown>) => delete rule.parameters],
    ['non_fast_forward', (rule: Record<string, unknown>) => (rule.parameters = {})],
    ['deletion', (rule: Record<string, unknown>) => (rule.parameters = null)],
  ] as const) {
    const report = await judged({
      [PATHS.rules]: ok(rulesAnswer(undefined, shaped(type, change))),
    });
    assert.deepEqual(report.problems, [{ code: 'settings_unreadable', read: 'rules' }], type);
  }
  const workflows = workflowsRule() as Record<string, unknown>;
  delete workflows.parameters;
  assert.deepEqual((await judged({ [PATHS.rules]: ok(rulesAnswer([workflows])) })).problems, [
    { code: 'settings_unreadable', read: 'rules' },
  ]);
  // A rule of a type the check does not judge keeps any shape.
  const other = await judged({
    [PATHS.rules]: ok(
      rulesAnswer(undefined, [...repositoryRules(), { type: 'update', parameters: 1 }]),
    ),
  });
  assert.deepEqual(codes(other), []);
});
