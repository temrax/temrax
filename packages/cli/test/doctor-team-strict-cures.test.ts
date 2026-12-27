// Cure for T1.3 A strict-reading finding 2:
// Include applicable merge-queue rulesets in exception checks under both `workflow-pr` and
// `workflow-queue`. (Finding 1, rejecting `teamCheck` alongside Enterprise `githubHost`, applies
// when `#619` adds `githubHost` after T1.3 A.)
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { judgeTeamRules, type TeamAnswers } from '@temrax/vcs-github';
import { platformChecks } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import {
  mergeQueueRule,
  ORG_RULESET,
  pullRequestRule,
  REPO_RULESET,
  repositoryAnswer,
  rulesAnswer,
  rulesetAnswer,
  statusChecksRule,
  workflowsRule,
} from '../../vcs-github/test/support/settings-answers.ts';

function workflowRule() {
  const { type, parameters } = workflowsRule();
  return {
    type,
    parameters: {
      ...parameters,
      workflows: [{ ...parameters.workflows[0]!, path: '.github/workflows/temrax.yml' }],
    },
  };
}

function strictCheckRule() {
  const { parameters } = statusChecksRule();
  return {
    type: 'required_status_checks',
    parameters: {
      ...parameters,
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: 'temrax', integration_id: 15368 }],
    },
  };
}

function codeOwnerReviewRule() {
  const { type, parameters } = pullRequestRule();
  return { type, parameters: { ...parameters, require_code_owner_review: true } };
}

function enforcedAnswersWithQueueRuleset(
  mode: 'workflow-pr' | 'workflow-queue',
  bypassActors: readonly Record<string, unknown>[] | undefined,
): TeamAnswers {
  const QUEUE_RULESET = 30;
  const repoRules: Record<string, unknown>[] = [
    codeOwnerReviewRule(),
    { type: 'non_fast_forward' },
    { type: 'deletion' },
    ...(mode === 'workflow-pr' ? [strictCheckRule()] : []),
  ];
  const baseRules = rulesAnswer([workflowRule()], repoRules);
  const queueRule = {
    ...mergeQueueRule(),
    ruleset_source_type: 'Repository',
    ruleset_source: 'temrax/temrax',
    ruleset_id: QUEUE_RULESET,
  };
  const queueRuleset: Record<string, unknown> = rulesetAnswer(QUEUE_RULESET, {
    name: 'queue-only',
  });
  if (bypassActors === undefined) delete queueRuleset['bypass_actors'];
  else queueRuleset['bypass_actors'] = [...bypassActors];
  return {
    repository: { ...repositoryAnswer(), private: false },
    rules: [...baseRules, queueRule],
    rulesets: new Map([
      [ORG_RULESET, rulesetAnswer(ORG_RULESET)],
      [REPO_RULESET, rulesetAnswer(REPO_RULESET)],
      [QUEUE_RULESET, queueRuleset],
    ]),
    access: null,
  };
}

for (const mode of ['workflow-pr', 'workflow-queue'] as const) {
  test(`finding 2 (${mode}): checks bypass actors on a separate merge-queue ruleset`, () => {
    const actor = { actor_id: 5, actor_type: 'Team', bypass_mode: 'always' };
    const expectedPass = mode === 'workflow-pr' ? 'enforced_pr' : 'enforced_queue';

    // Control: empty bypass list passes.
    const clean = judgeTeamRules(enforcedAnswersWithQueueRuleset(mode, []), mode);
    assert.equal(clean.state, expectedPass);
    assert.deepEqual(clean.findings, []);

    // Bypass actor on the merge-queue ruleset must yield exception / bypass.
    const excepted = judgeTeamRules(enforcedAnswersWithQueueRuleset(mode, [actor]), mode);
    assert.equal(excepted.state, 'exception');
    assert.deepEqual(
      excepted.findings.map((f) => f.code),
      ['bypass'],
    );

    // Unreadable bypass list on the merge-queue ruleset must yield unreadable / bypass_unreadable.
    const unreadable = judgeTeamRules(enforcedAnswersWithQueueRuleset(mode, undefined), mode);
    assert.equal(unreadable.state, 'unreadable');
    assert.deepEqual(
      unreadable.findings.map((f) => f.code),
      ['bypass_unreadable'],
    );
  });
}

test('join cure: proxy_auth_required reports team.check when teamCheck is configured', async () => {
  const github = () => ({
    run: async () => ({
      exit: 1,
      stdout: Buffer.from('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'),
      failure: 'proxy_auth' as const,
    }),
  });
  const baseConfig = {
    schemaVersion: 10,
    operation: { mode: 'single-user' },
    evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  };
  const withTeam = resolveConfig({
    project: JSON.stringify({ ...baseConfig, teamCheck: 'workflow-pr' }),
  });
  const single = resolveConfig({ project: JSON.stringify(baseConfig) });

  const [teamRes, ...rest] = await platformChecks(
    { github } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [withTeam],
  );
  assert.deepEqual(rest, []);
  assert.equal(teamRes!.id, 'team.check');
  assert.equal(teamRes!.status, 'blocked');
  assert.equal(teamRes!.reason, 'proxy_auth_required');

  const [legacy] = await platformChecks(
    { github } as unknown as Host,
    { gh: 'gh', repository: 'temrax/temrax' },
    [single],
  );
  assert.equal(legacy!.id, 'vcs.github.settings');
  assert.equal(legacy!.status, 'blocked');
  assert.equal(legacy!.reason, 'proxy_auth_required');
});
