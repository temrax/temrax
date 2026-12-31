// Trial QA plan rows (01–25) and pre-round cures for T1.3 part A (`team.check` in `temrax doctor`).
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig, type EffectiveConfig } from '@temrax/core/config';
import { judgeTeamRules, readTeamRules, type TeamCheck } from '@temrax/vcs-github';
import { run } from '../src/cli.ts';
import { platformChecks } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { makeWorld } from './support/world.ts';
import {
  failed,
  fakeGh,
  mergeQueueRule,
  ok,
  ORG_RULESET,
  PATHS,
  pullRequestRule,
  REPO_RULESET,
  REPOSITORY_ID,
  repositoryAnswer,
  rulesAnswer,
  rulesetAnswer,
  statusChecksRule,
  workflowsRule,
} from '../../vcs-github/test/support/settings-answers.ts';
import type { Answer } from '../../vcs-github/test/support/settings-answers.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

type Rule = Record<string, unknown>;

const ACCESS = '/repos/temrax/temrax/actions/permissions/access';
const SENTENCES = {
  prepared: 'The files are on main, but the check is not required yet.',
  enforced_pr:
    'Every pull request is tested on the state that lands, and GitHub requires an up-to-date branch.',
  enforced_queue: 'Every group of the merge queue is tested before it lands.',
  withoutWorkflow:
    'Error: only the check is required, not the workflow file of main. A change could alter its own check.',
  withoutCheck:
    'Error: a workflow is required, but the check temrax is not, so GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.',
  withoutUpToDate:
    'Error: the check is required, but GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.',
  mismatch: 'Error: the rules on GitHub do not match the setup:',
  exception: 'Error: this rule lets somebody merge without the check:',
  unreadable:
    'The protection is not confirmed: the rules or their list of excepted actors cannot be read with your account.',
} as const;

const workflow = (fields: Rule = {}, settings: Rule = {}) => {
  const { type, parameters } = workflowsRule();
  const file = { ...parameters.workflows[0]!, path: '.github/workflows/temrax.yml', ...fields };
  return { type, parameters: { ...parameters, ...settings, workflows: [file] } };
};
const check = (isStrict = true, app: number | null | 'omitted' = 15368, context = 'temrax') => {
  const { parameters } = statusChecksRule();
  const entry: Rule = { context };
  if (app !== 'omitted') entry.integration_id = app;
  return {
    type: 'required_status_checks',
    parameters: {
      ...parameters,
      strict_required_status_checks_policy: isStrict,
      required_status_checks: [entry],
    },
  };
};
const review = (isRequired = true, count = 0) => {
  const { type, parameters } = pullRequestRule();
  return {
    type,
    parameters: {
      ...parameters,
      require_code_owner_review: isRequired,
      required_approving_review_count: count,
    },
  };
};
const queue = (grouping_strategy = 'ALLGREEN') => {
  const { type, parameters } = mergeQueueRule();
  return { type, parameters: { ...parameters, grouping_strategy } };
};
const kept = [{ type: 'non_fast_forward' }, { type: 'deletion' }];
const actor = { actor_id: 5, actor_type: 'Team', bypass_mode: 'always' };

const single = resolveConfig({ project: '{"schemaVersion":7}' });
const withTeam = (teamCheck: TeamCheck): EffectiveConfig =>
  resolveConfig({ project: JSON.stringify({ schemaVersion: 10, teamCheck }) });
const teamGovernance = (): EffectiveConfig =>
  Object.assign({}, single, { operation: { mode: 'team' } }) as EffectiveConfig;

interface RulesInput {
  readonly organization?: readonly Rule[];
  readonly repository?: readonly Rule[];
  readonly extraRules?: readonly Rule[];
  readonly rulesets?: Readonly<Record<number, Rule>>;
  readonly access?: Answer | undefined;
  readonly defaultBranch?: string;
}

function answersOf({
  organization,
  repository,
  extraRules = [],
  rulesets = {},
  access,
  defaultBranch = 'main',
}: RulesInput = {}) {
  const baseRules = rulesAnswer(
    organization ?? [workflow()],
    repository ?? [review(), ...kept, check()],
  );
  const allRules = [...baseRules, ...extraRules];
  const map = new Map<string, Answer>([
    [
      PATHS.repository,
      ok({ ...repositoryAnswer(), default_branch: defaultBranch, private: access !== undefined }),
    ],
    [PATHS.rules, ok(allRules)],
  ]);
  const ids = new Set<number>([ORG_RULESET, REPO_RULESET]);
  for (const rule of allRules) if (typeof rule.ruleset_id === 'number') ids.add(rule.ruleset_id);
  for (const id of ids) map.set(PATHS.ruleset(id), ok(rulesetAnswer(id, rulesets[id])));
  if (access !== undefined) map.set(ACCESS, access);
  return map;
}

function ghHost(
  answers: ReadonlyMap<string, Answer>,
  signIn: { exit: number | null; failure?: 'rate_limit'; retryAfter?: string } = { exit: 0 },
  rulesLimit?: { retryAfter?: string },
) {
  const { runner, calls } = fakeGh(answers);
  const invocations: readonly (readonly string[])[] = [];
  const recorded: (readonly string[])[] = [];
  const github = () => ({
    run: async (args: readonly string[], input: Uint8Array | null, limit: number) => {
      recorded.push(args);
      if (args.includes('/user'))
        return {
          exit: signIn.exit,
          stdout: new Uint8Array(),
          ...(signIn.failure ? { failure: signIn.failure } : {}),
          ...(signIn.retryAfter ? { retryAfter: signIn.retryAfter } : {}),
        };
      if (rulesLimit !== undefined && args.some((a) => a.includes('/rules/branches/')))
        return {
          exit: 1,
          stdout: new Uint8Array(),
          failure: 'rate_limit' as const,
          ...(rulesLimit.retryAfter ? { retryAfter: rulesLimit.retryAfter } : {}),
        };
      return runner.run(args, input, limit);
    },
  });
  void invocations;
  return { github, calls, recorded };
}

async function runDoctorCli(
  t: test.TestContext,
  args: readonly string[],
  answers: ReadonlyMap<string, Answer>,
  options: {
    readonly config?: Record<string, unknown>;
    readonly signIn?: { exit: number | null; failure?: 'rate_limit'; retryAfter?: string };
    readonly rulesLimit?: { retryAfter?: string };
    readonly origin?: string;
    readonly setupRepo?: (repository: string) => void;
  } = {},
) {
  const world = makeWorld(t, options.config ? { config: options.config } : {});
  git(world.repository, [
    'remote',
    'add',
    'origin',
    options.origin ?? 'https://github.com/temrax/temrax.git',
  ]);
  writeFileSync(
    join(world.repository, 'package.json'),
    JSON.stringify({ name: 'toy-team', private: true, scripts: { test: 'node --test' } }),
  );
  writeFileSync(
    join(world.repository, 'ok.test.mjs'),
    "import test from 'node:test'; test('ok', () => {});\n",
  );
  git(world.repository, ['add', 'package.json', 'ok.test.mjs']);
  git(world.repository, ['commit', '-q', '-m', 'add node test']);
  options.setupRepo?.(world.repository);
  const { github, calls, recorded } = ghHost(answers, options.signIn, options.rulesLimit);
  const exit = await run(
    args.map((a) => (a === '<REPO>' ? world.repository : a === '<GH>' ? process.execPath : a)),
    { ...world.host, github },
  );
  const report = JSON.parse(world.lines.at(-1)!) as {
    exit: number;
    checks: {
      id: string;
      status: string;
      reason: string | null;
      detail: Record<string, unknown>;
    }[];
    environmentProbes: { id: string; context: string; status: string; reason: string | null }[];
    operatorSteps: string[];
  };
  return { world, exit, report, calls, recorded };
}

test('rows 01, 02, 19: CLI doctor exit, report shape, probes, and enforced vs blocked twins', async (t) => {
  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const repoRules =
      mode === 'workflow-queue' ? [review(), ...kept, queue()] : [review(), ...kept, check()];
    const pass = await runDoctorCli(
      t,
      [
        'doctor',
        '--verify-repository',
        '<REPO>',
        '--vcs',
        'github',
        '--gh',
        '<GH>',
        '--repository-name',
        'temrax/temrax',
      ],
      answersOf({ repository: repoRules }),
      { config: { schemaVersion: 10, teamCheck: mode } },
    );
    assert.equal(pass.exit, EXIT.passed, JSON.stringify(pass.report));
    assert.equal(pass.report.exit, EXIT.passed);
    assert.equal(
      pass.report.checks.some((c) => c.id === 'vcs.github.settings'),
      false,
    );
    const teamChecks = pass.report.checks.filter((c) => c.id === 'team.check');
    assert.equal(teamChecks.length, 1);
    const [tc] = teamChecks;
    assert.equal(tc!.status, 'passed');
    assert.equal(tc!.reason, null);
    assert.equal(tc!.detail.state, mode === 'workflow-pr' ? 'enforced_pr' : 'enforced_queue');
    assert.equal(
      tc!.detail.sentence,
      mode === 'workflow-pr' ? SENTENCES.enforced_pr : SENTENCES.enforced_queue,
    );
    assert.deepEqual(tc!.detail.findings, []);
    const probe = pass.report.environmentProbes.find((p) => p.id === 'team.check');
    assert.deepEqual(probe, {
      id: 'team.check',
      context: 'mergeGovernance',
      status: 'passed',
      reason: null,
    });

    // Blocked twin: empty active rules -> prepared, exit 1, failed mergeGovernance probe.
    const empty = answersOf({ organization: [], repository: [] });
    empty.set(PATHS.rules, ok([]));
    const blocked = await runDoctorCli(
      t,
      [
        'doctor',
        '--verify-repository',
        '<REPO>',
        '--vcs',
        'github',
        '--gh',
        '<GH>',
        '--repository-name',
        'temrax/temrax',
      ],
      empty,
      { config: { schemaVersion: 10, teamCheck: mode } },
    );
    assert.equal(blocked.exit, EXIT.domainBlocked);
    assert.equal(blocked.report.exit, EXIT.domainBlocked);
    const blockedCheck = blocked.report.checks.find((c) => c.id === 'team.check')!;
    assert.equal(blockedCheck.status, 'blocked');
    assert.equal(blockedCheck.reason, 'prepared');
    assert.equal(blockedCheck.detail.state, 'prepared');
    assert.equal(blockedCheck.detail.sentence, SENTENCES.prepared);
    assert.deepEqual(blockedCheck.detail.findings, []);
    assert.match(
      String(blockedCheck.detail.next),
      /temrax-check\.ruleset\.json.*temrax-main\.ruleset\.json/u,
    );
    assert.deepEqual(
      blocked.report.environmentProbes.find((p) => p.id === 'team.check'),
      { id: 'team.check', context: 'mergeGovernance', status: 'failed', reason: 'prepared' },
    );
  }
});

test('rows 03, 04, 05, 06: empty rules, exact workflow bindings (bare main, 40-char pin), check capitalization and app IDs', async () => {
  // Row 04: bare 'main' ref and 40-char commit pin produce exact binding and ruleset ID.
  for (const [fields, expectedBinding] of [
    [{ ref: 'main' }, 'other_ref'],
    [{ sha: 'a'.repeat(40) }, 'fixed_commit'],
    [{ path: '.github/workflows/other.yml' }, 'other_file'],
    [{ repository_id: 7 }, 'other_repository'],
  ] as const) {
    const { github } = ghHost(answersOf({ organization: [workflow(fields)] }));
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam('workflow-pr')],
    );
    assert.equal(res!.status, 'blocked');
    assert.equal(res!.detail.state, 'mismatch');
    const [finding] = res!.detail.findings as {
      code: string;
      binding: string;
      ruleset: number;
      cause: string;
      next: string;
    }[];
    assert.equal(finding!.code, 'required_workflow_unbound');
    assert.equal(finding!.binding, expectedBinding);
    assert.equal(finding!.ruleset, ORG_RULESET);
    assert.ok(finding!.cause && finding!.next);
  }

  // Row 05: case-sensitive context ('Temrax', 'TEMRAX') -> incomplete / check_missing.
  for (const wrongContext of ['Temrax', 'TEMRAX', 'build']) {
    const { github } = ghHost(
      answersOf({ repository: [review(), ...kept, check(true, 15368, wrongContext)] }),
    );
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam('workflow-pr')],
    );
    assert.equal(res!.status, 'blocked');
    assert.equal(res!.reason, 'check_missing');
    assert.equal(res!.detail.state, 'incomplete');
    assert.equal(res!.detail.sentence, SENTENCES.withoutCheck);
  }

  // Row 06: integration_id missing, explicit null, or wrong app (99999) -> check_unbound; 15368 passes.
  for (const app of ['omitted', null, 99999] as const) {
    const { github } = ghHost(answersOf({ repository: [review(), ...kept, check(true, app)] }));
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam('workflow-pr')],
    );
    assert.equal(res!.status, 'blocked', `app=${String(app)}`);
    assert.equal(res!.reason, 'check_unbound', `app=${String(app)}`);
    assert.equal(res!.detail.state, 'mismatch', `app=${String(app)}`);
  }
});

test('rows 10, 11, 12: mixed queue strategies, independent direct paths, ordinary approvals, and creation exemption + null rejection', async () => {
  // Row 10: one ALLGREEN + one HEADGREEN queue -> queue_not_all_green under both modes; two ALLGREEN pass.
  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const baseRepo = mode === 'workflow-pr' ? [review(), ...kept, check()] : [review(), ...kept];
    const { github: badGh } = ghHost(
      answersOf({ repository: [...baseRepo, queue('ALLGREEN'), queue('HEADGREEN')] }),
    );
    const [bad] = await platformChecks(
      { github: badGh } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam(mode)],
    );
    assert.equal(bad!.status, 'blocked');
    assert.equal(bad!.reason, 'queue_not_all_green');
    assert.equal(bad!.detail.state, 'mismatch');

    const { github: goodGh } = ghHost(
      answersOf({ repository: [...baseRepo, queue('ALLGREEN'), queue('ALLGREEN')] }),
    );
    const [good] = await platformChecks(
      { github: goodGh } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam(mode)],
    );
    assert.equal(good!.status, 'passed');
  }

  // Row 11: independently remove pull_request, non_fast_forward, deletion under both modes.
  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const modeRule = mode === 'workflow-pr' ? check() : queue();
    for (const missing of ['pull_request', 'non_fast_forward', 'deletion'] as const) {
      const repoRules = [
        ...(missing === 'pull_request' ? [] : [review()]),
        ...(missing === 'non_fast_forward' ? [] : [{ type: 'non_fast_forward' }]),
        ...(missing === 'deletion' ? [] : [{ type: 'deletion' }]),
        modeRule,
      ];
      const { github } = ghHost(answersOf({ repository: repoRules }));
      const [res] = await platformChecks(
        { github } as unknown as Host,
        { gh: 'gh', repository: 'temrax/temrax' },
        [withTeam(mode)],
      );
      assert.equal(res!.status, 'blocked');
      assert.equal(res!.detail.state, 'mismatch');
      const findings = res!.detail.findings as { code: string; rule?: string }[];
      assert.deepEqual(
        findings.map((f) => [f.code, f.rule]),
        [['direct_path', missing]],
      );
    }

    // Ordinary approving review count (2) cannot substitute for code-owner review.
    const { github } = ghHost(answersOf({ repository: [review(false, 2), ...kept, modeRule] }));
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam(mode)],
    );
    assert.equal(res!.status, 'blocked');
    assert.equal(res!.reason, 'code_owner_review_missing');
  }

  // Row 12: do_not_enforce_on_create=true names ruleset; unrelated workflow exemption does not block;
  // explicit null for do_not_enforce_on_create is unreadable (Finding 3).
  const { github: exemptGh } = ghHost(
    answersOf({ organization: [workflow({}, { do_not_enforce_on_create: true })] }),
  );
  const [exempt] = await platformChecks(
    { github: exemptGh } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [withTeam('workflow-pr')],
  );
  assert.equal(exempt!.status, 'blocked');
  assert.equal(
    (exempt!.detail.findings as { code: string; ruleset: number }[])[0]!.code,
    'required_workflow_exempt',
  );
  assert.equal(
    (exempt!.detail.findings as { code: string; ruleset: number }[])[0]!.ruleset,
    ORG_RULESET,
  );

  const unrelatedExempt = {
    ...workflow(
      { path: '.github/workflows/scan.yml', repository_id: 7 },
      { do_not_enforce_on_create: true },
    ),
    ruleset_source_type: 'Organization',
    ruleset_source: 'temrax',
    ruleset_id: 99,
  };
  const { github: okExemptGh } = ghHost(answersOf({ extraRules: [unrelatedExempt] }));
  const [okExempt] = await platformChecks(
    { github: okExemptGh } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [withTeam('workflow-pr')],
  );
  assert.equal(okExempt!.status, 'passed');

  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const repoRules =
      mode === 'workflow-pr' ? [review(), ...kept, check()] : [review(), ...kept, queue()];
    const { github: nullGh } = ghHost(
      answersOf({
        organization: [workflow({}, { do_not_enforce_on_create: null })],
        repository: repoRules,
      }),
    );
    const [nullRes] = await platformChecks(
      { github: nullGh } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam(mode)],
    );
    assert.equal(nullRes!.status, 'blocked');
    assert.equal(nullRes!.detail.state, 'unreadable');
    assert.equal(nullRes!.reason, 'settings_unreadable');
  }
});

test('rows 13, 14, 15: reversed rulesets, unrelated checks, foreign same-path workflow bypass (Finding 4), per-rule bypasses, unreadable bypass forms', async () => {
  // Row 13 + Finding 4: foreign repository workflow with the SAME path `.github/workflows/temrax.yml`
  // in an unrelated ruleset with a bypass actor must NOT block a valid setup.
  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const foreignSamePath = {
      ...workflow({ path: '.github/workflows/temrax.yml', repository_id: 7 }),
      ruleset_source_type: 'Organization',
      ruleset_source: 'temrax',
      ruleset_id: 77,
    };
    const unrelatedCheck = check(false, null, 'lint');
    const repoRules =
      mode === 'workflow-pr'
        ? [unrelatedCheck, check(), ...kept, review()]
        : [check(false, null, 'temrax'), queue(), ...kept, review()];
    const { github } = ghHost(
      answersOf({
        organization: [workflow(), workflow()],
        repository: repoRules,
        extraRules: [foreignSamePath],
        rulesets: { 77: { name: 'foreign-temrax', bypass_actors: [actor] } },
      }),
    );
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam(mode)],
    );
    assert.equal(res!.status, 'passed', JSON.stringify(res));
    assert.equal(res!.detail.state, mode === 'workflow-pr' ? 'enforced_pr' : 'enforced_queue');
  }

  // Row 14: bypass on non_fast_forward-only ruleset, deletion-only ruleset, and duplicate protection;
  // multiple bypassed rulesets report ALL of them.
  for (const isolatedType of ['non_fast_forward', 'deletion'] as const) {
    const otherKept = kept.filter((r) => r.type !== isolatedType);
    const isolatedRule = {
      type: isolatedType,
      ruleset_source_type: 'Repository',
      ruleset_source: 'temrax/temrax',
      ruleset_id: 55,
    };
    const { github } = ghHost(
      answersOf({
        repository: [review(), ...otherKept, check()],
        extraRules: [isolatedRule],
        rulesets: { 55: { name: `only-${isolatedType}`, bypass_actors: [actor] } },
      }),
    );
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam('workflow-pr')],
    );
    assert.equal(res!.status, 'blocked');
    assert.equal(res!.detail.state, 'exception');
    assert.deepEqual(
      (res!.detail.findings as { code: string; ruleset: number; name: string }[]).map((f) => [
        f.code,
        f.ruleset,
        f.name,
      ]),
      [['bypass', 55, `only-${isolatedType}`]],
    );
  }

  // Two relevant rulesets both have bypass actors -> both reported.
  const { github: dualBypassGh } = ghHost(
    answersOf({
      rulesets: {
        [ORG_RULESET]: { name: 'org-rule', bypass_actors: [actor] },
        [REPO_RULESET]: { name: 'repo-rule', bypass_actors: [actor] },
      },
    }),
  );
  const [dualBypass] = await platformChecks(
    { github: dualBypassGh } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [withTeam('workflow-pr')],
  );
  assert.equal(dualBypass!.detail.state, 'exception');
  assert.deepEqual(
    (dualBypass!.detail.findings as { ruleset: number }[]).map((f) => f.ruleset),
    [ORG_RULESET, REPO_RULESET],
  );

  // Row 15: null, non-list bypass_actors and omitted current_user_can_bypass -> unreadable / bypass_unreadable.
  for (const override of [
    { bypass_actors: null },
    { bypass_actors: {} },
    { current_user_can_bypass: undefined },
  ]) {
    const { github } = ghHost(answersOf({ rulesets: { [REPO_RULESET]: override } }));
    const [res] = await platformChecks(
      { github } as unknown as Host,
      { gh: 'gh', repository: 'temrax/temrax' },
      [withTeam('workflow-pr')],
    );
    assert.equal(res!.status, 'blocked');
    assert.equal(res!.detail.state, 'unreadable');
    assert.equal(res!.reason, 'bypass_unreadable');
    assert.equal(res!.detail.sentence, SENTENCES.unreadable);
  }
});

test('rows 16, 17, 24: public repo skips access GET, enterprise access passes, 99 vs 100 rules, malformed JSON/IDs, GET-only on main despite develop default', async () => {
  // Row 16: public repo issues ZERO /actions/permissions/access requests.
  const pub = ghHost(answersOf());
  const pubReport = await readTeamRules(
    { repository: 'temrax/temrax', runner: pub.github() },
    'workflow-pr',
  );
  assert.equal(pubReport.state, 'enforced_pr');
  assert.equal(
    pub.calls.some((args) => args.includes(ACCESS)),
    false,
  );

  // Row 16: private repo with access_level='enterprise' passes under both modes.
  for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
    const repoRules =
      mode === 'workflow-pr' ? [review(), ...kept, check()] : [review(), ...kept, queue()];
    const ent = ghHost(
      answersOf({ repository: repoRules, access: ok({ access_level: 'enterprise' }) }),
    );
    const report = await readTeamRules({ repository: 'temrax/temrax', runner: ent.github() }, mode);
    assert.equal(report.state, mode === 'workflow-pr' ? 'enforced_pr' : 'enforced_queue');
  }

  // Row 17: 99 active rules pass; 100 active rules fail with settings_unreadable (read: 'rules').
  const pad = (count: number) =>
    Array.from({ length: count }, () => ({
      type: 'commit_message_pattern',
      parameters: {},
      ruleset_source_type: 'Repository',
      ruleset_source: 'temrax/temrax',
      ruleset_id: REPO_RULESET,
    }));
  const baseCount = 5; // 1 workflow + 1 review + 2 kept + 1 check
  const n99 = ghHost(answersOf({ extraRules: pad(99 - baseCount) }));
  assert.equal(
    (await readTeamRules({ repository: 'temrax/temrax', runner: n99.github() }, 'workflow-pr'))
      .state,
    'enforced_pr',
  );
  const n100 = ghHost(answersOf({ extraRules: pad(100 - baseCount) }));
  const r100 = await readTeamRules(
    { repository: 'temrax/temrax', runner: n100.github() },
    'workflow-pr',
  );
  assert.equal(r100.state, 'unreadable');
  assert.deepEqual(r100.findings, [{ code: 'settings_unreadable', read: 'rules' }]);

  // Row 17: malformed JSON, duplicate JSON keys, and invalid repository IDs fail closed.
  for (const bad of [
    { path: PATHS.rules, answer: { exit: 0, text: '{not json' } },
    { path: PATHS.repository, answer: { exit: 0, text: '{"id":1,"id":1,"private":false}' } },
    { path: PATHS.repository, answer: ok({ ...repositoryAnswer(), id: 0, private: false }) },
    { path: PATHS.repository, answer: ok({ ...repositoryAnswer(), id: -5, private: false }) },
    { path: PATHS.repository, answer: ok({ ...repositoryAnswer(), id: 1.5, private: false }) },
  ]) {
    const answers = answersOf();
    answers.set(bad.path, bad.answer);
    const { github } = ghHost(answers);
    const report = await readTeamRules(
      { repository: 'temrax/temrax', runner: github() },
      'workflow-pr',
    );
    assert.equal(report.state, 'unreadable');
    assert.equal(report.findings[0]!.code, 'settings_unreadable');
  }

  // Row 24: every call is GET, zero writes/GraphQL, default_branch='develop' still reads rules of 'main',
  // repeated ruleset IDs fetched once.
  const devAnswers = answersOf({
    defaultBranch: 'develop',
    access: ok({ access_level: 'organization' }),
    extraRules: [
      {
        type: 'commit_message_pattern',
        parameters: {},
        ruleset_source_type: 'Repository',
        ruleset_source: 'temrax/temrax',
        ruleset_id: REPO_RULESET,
      },
    ],
  });
  const dev = ghHost(devAnswers);
  const devReport = await readTeamRules(
    { repository: 'temrax/temrax', runner: dev.github() },
    'workflow-pr',
  );
  assert.equal(devReport.state, 'enforced_pr');
  assert.ok(dev.recorded.length > 0);
  for (const args of dev.recorded) {
    assert.equal(args[0], 'api');
    assert.ok(args.includes('-X') && args[args.indexOf('-X') + 1] === 'GET', JSON.stringify(args));
    assert.equal(args.includes('graphql'), false);
    assert.equal(args.includes('-f'), false);
    assert.equal(args.includes('-F'), false);
  }
  assert.deepEqual(
    dev.calls.map((args) => args.at(-1)),
    [
      PATHS.repository,
      '/repos/temrax/temrax/rules/branches/main?per_page=100',
      PATHS.ruleset(ORG_RULESET),
      PATHS.ruleset(REPO_RULESET),
      ACCESS,
    ],
  );
});

test('rows 20, 21, 22: CLI config precedence (--verify-base, --config-dir, uncommitted edit), conflict both orders, not_requested without --vcs github or with --vcs local', async (t) => {
  // Row 20: committed HEAD beats installed --config-dir; uncommitted edit ignored; --verify-base wins.
  const installedDir = join(makeWorld(t).root, 'installed-queue');
  mkdirSync(installedDir, { recursive: true });
  writeFileSync(
    join(installedDir, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 10, teamCheck: 'workflow-queue' }),
  );
  let firstCommit = '';
  const cliArgs = (extra: readonly string[] = []) => [
    'doctor',
    '--config-dir',
    installedDir,
    '--verify-repository',
    '<REPO>',
    ...extra,
    '--vcs',
    'github',
    '--gh',
    '<GH>',
    '--repository-name',
    'temrax/temrax',
  ];
  const runPrecedence = await runDoctorCli(t, cliArgs(), answersOf(), {
    config: { schemaVersion: 10, teamCheck: 'workflow-queue' },
    setupRepo: (repo) => {
      firstCommit = git(repo, ['rev-parse', 'HEAD']).trim();
      writeFileSync(
        join(repo, 'temrax.config.json'),
        JSON.stringify({ schemaVersion: 10, teamCheck: 'workflow-pr' }),
      );
      git(repo, ['add', 'temrax.config.json']);
      git(repo, ['commit', '-q', '-m', 'switch to pr']);
      // Uncommitted working-copy edit back to workflow-queue must NOT override HEAD.
      writeFileSync(
        join(repo, 'temrax.config.json'),
        JSON.stringify({ schemaVersion: 10, teamCheck: 'workflow-queue' }),
      );
    },
  });
  assert.equal(runPrecedence.exit, EXIT.passed, JSON.stringify(runPrecedence.report));
  const headCheck = runPrecedence.report.checks.find((c) => c.id === 'team.check')!;
  assert.equal(headCheck.detail.teamCheck, 'workflow-pr');
  assert.equal(headCheck.detail.state, 'enforced_pr');

  // Selecting --verify-base <firstCommit> (which had workflow-queue) against PR-only rules gives queue_missing.
  const { github } = ghHost(answersOf());
  const baseExit = await run(
    [
      'doctor',
      '--config-dir',
      installedDir,
      '--verify-repository',
      runPrecedence.world.repository,
      '--verify-base',
      firstCommit,
      '--vcs',
      'github',
      '--gh',
      process.execPath,
      '--repository-name',
      'temrax/temrax',
    ],
    { ...runPrecedence.world.host, github },
  );
  assert.equal(baseExit, EXIT.domainBlocked);
  const baseReport = JSON.parse(runPrecedence.world.lines.at(-1)!) as {
    checks: { id: string; reason: string; detail: Record<string, unknown> }[];
  };
  const baseCheck = baseReport.checks.find((c) => c.id === 'team.check')!;
  assert.equal(baseCheck.detail.teamCheck, 'workflow-queue');
  assert.equal(baseCheck.reason, 'queue_missing');

  // Installed-only (--config-dir without --verify-repository) uses installed teamCheck.
  const installedOnly = await runDoctorCli(
    t,
    [
      'doctor',
      '--config-dir',
      installedDir,
      '--vcs',
      'github',
      '--gh',
      '<GH>',
      '--repository-name',
      'temrax/temrax',
    ],
    answersOf({ repository: [review(), ...kept, queue()] }),
  );
  assert.equal(installedOnly.exit, EXIT.passed);
  assert.equal(
    installedOnly.report.checks.find((c) => c.id === 'team.check')!.detail.state,
    'enforced_queue',
  );

  // Row 21: mode conflict in BOTH source orders, with AND without --vcs github, zero GitHub calls.
  for (const configurations of [
    [teamGovernance(), withTeam('workflow-pr')],
    [withTeam('workflow-pr'), teamGovernance()],
  ] as const) {
    for (const request of [null, { gh: 'gh', repository: 'temrax/temrax' }] as const) {
      const gh = ghHost(answersOf());
      const [res] = await platformChecks(
        { github: gh.github } as unknown as Host,
        request,
        configurations,
      );
      assert.equal(res!.id, 'team.check');
      assert.equal(res!.status, 'blocked');
      assert.equal(res!.reason, 'team_check_mode_conflict');
      assert.equal(gh.recorded.length, 0);
    }
  }

  // Row 22: omitting --vcs github (and localTarget) -> not_run/not_requested, exit 0, zero GitHub calls.
  const withoutVcs = await runDoctorCli(
    t,
    ['doctor', '--verify-repository', '<REPO>'],
    answersOf(),
    { config: { schemaVersion: 10, teamCheck: 'workflow-pr' } },
  );
  assert.equal(withoutVcs.exit, EXIT.passed, JSON.stringify(withoutVcs.report));
  assert.equal(withoutVcs.recorded.length, 0);
  const notAsked = withoutVcs.report.checks.find((c) => c.id === 'team.check')!;
  assert.deepEqual([notAsked.status, notAsked.reason], ['not_run', 'not_requested']);
  assert.match(
    String(notAsked.detail.next),
    /--vcs github --gh <file> --repository-name <owner\/name>/u,
  );
  assert.equal(
    withoutVcs.report.environmentProbes.some((p) => p.id === 'team.check'),
    false,
  );
  const [localNotAsked] = await platformChecks(
    {} as Host,
    {
      localTarget: async () => {
        throw new Error('must not be called');
      },
    },
    [withTeam('workflow-queue')],
  );
  assert.deepEqual(
    [localNotAsked!.id, localNotAsked!.status, localNotAsked!.reason],
    ['team.check', 'not_run', 'not_requested'],
  );
});

test('row 23 & finding 5: CLI doctor rate_limited for team.check includes retry wait advice in operatorSteps', async (t) => {
  const retryAfter = '2027-01-02T13:00:00Z';
  for (const [label, opts, expected] of [
    [
      'sign-in with retryAfter',
      { signIn: { exit: 1, failure: 'rate_limit' as const, retryAfter } },
      /try again from 13:00 UTC/u,
    ],
    [
      'sign-in without retryAfter',
      { signIn: { exit: 1, failure: 'rate_limit' as const } },
      /wait at least a minute/u,
    ],
    ['rules with retryAfter', { rulesLimit: { retryAfter } }, /try again from 13:00 UTC/u],
    ['rules without retryAfter', { rulesLimit: {} }, /wait at least a minute/u],
  ] as const) {
    const res = await runDoctorCli(
      t,
      [
        'doctor',
        '--verify-repository',
        '<REPO>',
        '--vcs',
        'github',
        '--gh',
        '<GH>',
        '--repository-name',
        'temrax/temrax',
      ],
      answersOf(),
      { config: { schemaVersion: 10, teamCheck: 'workflow-pr' }, ...opts },
    );
    assert.equal(res.exit, EXIT.domainBlocked, label);
    const tc = res.report.checks.find((c) => c.id === 'team.check')!;
    assert.equal(tc.status, 'blocked', label);
    assert.equal(tc.reason, 'rate_limited', label);
    assert.ok(
      res.report.operatorSteps.some((step) => expected.test(step)),
      `${label}: missing retry advice in ${JSON.stringify(res.report.operatorSteps)}`,
    );
  }
});

test('finding 6: foreign-origin refusal reports team.check when teamCheck is configured', async () => {
  const other = { host: 'git.example.invalid', path: 'Temrax/temrax' };
  const { github, recorded } = ghHost(answersOf());
  const [res, ...rest] = await platformChecks(
    { github } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [withTeam('workflow-pr')],
    other,
  );
  assert.deepEqual(rest, []);
  assert.deepEqual(recorded, []);
  assert.deepEqual(res, {
    id: 'team.check',
    status: 'blocked',
    reason: 'host_unsupported',
    detail: {
      message: 'Temrax works with repositories on github.com. This one is on git.example.invalid.',
    },
  });

  // Control: without teamCheck, foreign-origin refusal keeps vcs.github.settings.
  const [legacy] = await platformChecks(
    { github } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [single],
    other,
  );
  assert.equal(legacy!.id, 'vcs.github.settings');
  assert.equal(legacy!.reason, 'host_unsupported');
});

test('judgeTeamRules directly verifies clean pass and refusal invariants', () => {
  const report = judgeTeamRules(
    {
      repository: { ...repositoryAnswer(), private: false },
      rules: rulesAnswer([workflow()], [review(), ...kept, check()]),
      rulesets: new Map([
        [ORG_RULESET, rulesetAnswer(ORG_RULESET)],
        [REPO_RULESET, rulesetAnswer(REPO_RULESET)],
      ]),
      access: null,
    },
    'workflow-pr',
  );
  assert.equal(report.state, 'enforced_pr');
  assert.deepEqual(report.findings, []);
});
