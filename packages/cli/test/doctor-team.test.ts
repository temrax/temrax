// Doctor and the check of a team: recorded forms of GitHub's answers in, the state and its words out.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { resolveConfig, type EffectiveConfig } from '@temrax/core/config';
import type { TeamCheck } from '@temrax/vcs-github';
import { run } from '../src/cli.ts';
import { platformChecks } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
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

type Rule = Record<string, unknown>;

const ACCESS = '/repos/temrax/temrax/actions/permissions/access';
const SENTENCES: Readonly<Record<string, string>> = {
  prepared: 'The files are on main, but the check is not required yet.',
  enforced_pr:
    'Every pull request is tested on the state that lands, and GitHub requires an up-to-date branch.',
  enforced_queue: 'Every group of the merge queue is tested before it lands.',
  'incomplete:check':
    'Error: a workflow is required, but the check temrax is not, so GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.',
  'incomplete:up-to-date':
    'Error: the check is required, but GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.',
  'incomplete:workflow':
    'Error: only the check is required, not the workflow file of main. A change could alter its own check.',
  mismatch: 'Error: the rules on GitHub do not match the setup:',
  exception: 'Error: this rule lets somebody merge without the check:',
  unreadable:
    'The protection is not confirmed: the rules or their list of excepted actors cannot be read with your account.',
};
/** The two causes that a reader could take for each other: no required check, and one that is not strict. */
const CAUSES: Readonly<Record<string, string>> = {
  check_missing: 'temrax is no required status check of main.',
  up_to_date_missing: 'The required status check temrax also passes for a branch behind main.',
};

const workflow = (fields: Rule = {}, settings: Rule = {}) => {
  const { type, parameters } = workflowsRule();
  const file = { ...parameters.workflows[0]!, path: '.github/workflows/temrax.yml', ...fields };
  return { type, parameters: { ...parameters, ...settings, workflows: [file] } };
};
const check = (isStrict = true, app: number | null = 15368, context = 'temrax') => {
  const { parameters } = statusChecksRule();
  return {
    type: 'required_status_checks',
    parameters: {
      ...parameters,
      strict_required_status_checks_policy: isStrict,
      required_status_checks: [{ context, ...(app === null ? {} : { integration_id: app }) }],
    },
  };
};
const review = (isRequired = true) => {
  const { type, parameters } = pullRequestRule();
  return { type, parameters: { ...parameters, require_code_owner_review: isRequired } };
};
const queue = (grouping_strategy = 'ALLGREEN') => {
  const { type, parameters } = mergeQueueRule();
  return { type, parameters: { ...parameters, grouping_strategy } };
};
const kept = [{ type: 'non_fast_forward' }, { type: 'deletion' }];

interface Rules {
  readonly organization?: readonly Rule[];
  readonly repository?: readonly Rule[];
  readonly rulesets?: Readonly<Record<number, Rule>>;
  readonly access?: Answer | undefined;
}

/** Rules that hold for `workflow-pr`, except what a case says. */
function answersOf({ organization, repository, rulesets = {}, access }: Rules = {}) {
  const rules = rulesAnswer(
    organization ?? [workflow()],
    repository ?? [review(), ...kept, check()],
  );
  return new Map([
    [PATHS.repository, ok({ ...repositoryAnswer(), private: access !== undefined })],
    [PATHS.rules, ok(rules)],
    ...[ORG_RULESET, REPO_RULESET].map(
      (id) => [PATHS.ruleset(id), ok(rulesetAnswer(id, rulesets[id]))] as const,
    ),
    ...(access ? [[ACCESS, access] as const] : []),
  ]);
}

/** A file of another repository that the organization requires, by a ruleset that excepts somebody. */
function addForeign(answers: Map<string, Answer>) {
  const rules = JSON.parse(answers.get(PATHS.rules)!.text) as Rule[];
  const rule = workflow({ path: '.github/workflows/scan.yml', repository_id: 7 });
  const source = { ruleset_source_type: 'Organization', ruleset_source: 'temrax', ruleset_id: 9 };
  answers.set(PATHS.rules, ok([{ ...rule, ...source }, ...rules]));
  const actor = { actor_id: 5, actor_type: 'Team', bypass_mode: 'always' };
  answers.set(PATHS.ruleset(9), ok(rulesetAnswer(9, { bypass_actors: [actor] })));
}

const single = resolveConfig({ project: '{"schemaVersion":7}' });
const withTeam = (teamCheck: TeamCheck): EffectiveConfig =>
  resolveConfig({ project: JSON.stringify({ schemaVersion: 10, teamCheck }) });

async function doctor(
  answers: ReadonlyMap<string, Answer>,
  configurations: readonly EffectiveConfig[] = [withTeam('workflow-pr')],
  signIn: number | null = 0,
) {
  const { runner, calls } = fakeGh(answers);
  const host = {
    github: () => ({
      run: async (...args: Parameters<typeof runner.run>) =>
        args[0].includes('/user')
          ? { exit: signIn, stdout: new Uint8Array() }
          : runner.run(...args),
    }),
  } as unknown as Host;
  const checks = await platformChecks(
    host,
    { gh: 'gh', repository: 'temrax/temrax' },
    configurations,
  );
  return { checks, calls };
}

async function teamCheck(...args: Parameters<typeof doctor>) {
  const { checks } = await doctor(...args);
  assert.deepEqual(
    checks.map(({ id }) => id),
    ['team.check'],
  );
  const { status, reason, detail } = checks[0]!;
  const findings = detail.findings as { code: string; cause: string; next: string }[];
  return { status, reason, detail, findings, codes: findings.map(({ code }) => code) };
}

test('every state of the rules gets its words and its findings', async () => {
  const table = readFileSync(new URL('./support/team-rules.txt', import.meta.url), 'utf8');
  const rows = table.split(/\r?\n/u).filter((line) => line !== '' && !line.startsWith('#'));
  assert.equal(rows.length, 485);
  for (const row of rows) {
    const [given, expected] = row.split(' > ').map((part) => part.split(' '));
    const [switched, rules, file, status, group, pulls, history, exceptions, access, others] =
      given!;
    const [state, ...codes] = expected!;
    const files: Record<string, Rule[]> = {
      absent: [],
      'other-file': [workflow({ path: '.github/workflows/other.yml' })],
      'other-ref': [workflow({ ref: 'refs/heads/topic' })],
      'fixed-commit': [workflow({ sha: 'a'.repeat(40) })],
      'other-repository': [workflow({ repository_id: 7 })],
    };
    const statuses: Record<string, Rule[]> = {
      strict: [check()],
      'not-strict': [check(false)],
      'strict-unbound': [check(true, null)],
    };
    const groups: Record<string, Rule[]> = {
      'all-green': [queue()],
      'head-green': [queue('HEADGREEN')],
    };
    const reviews: Record<string, Rule[]> = { absent: [], 'no-code-owner': [review(false)] };
    const actor = { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' };
    const excepted: Record<string, Rule> = {
      some: { bypass_actors: [actor] },
      unreadable: { bypass_actors: undefined },
    };
    const accesses: Record<string, Answer> = {
      shared: ok({ access_level: 'organization' }),
      'not-shared': ok({ access_level: 'none' }),
      unreadable: failed('Forbidden'),
    };
    const answers = answersOf({
      organization: files[file!] ?? [workflow()],
      repository: [
        ...(reviews[pulls!] ?? [review()]),
        ...(history === 'open' ? [] : kept),
        ...(statuses[status!] ?? []),
        ...(groups[group!] ?? []),
      ],
      rulesets: { [REPO_RULESET]: excepted[exceptions!] ?? {} },
      access: accesses[access!],
    });
    if (others === 'foreign') addForeign(answers);
    if (rules === 'unreadable') answers.set(PATHS.rules, failed());
    const result = await teamCheck(answers, [withTeam(switched as TeamCheck)]);
    assert.equal(result.detail.sentence, SENTENCES[state!], row);
    assert.equal(result.detail.state, state!.split(':')[0], row);
    assert.deepEqual([...new Set(result.codes)].sort(), codes, row);
    assert.equal(result.status, state!.startsWith('enforced') ? 'passed' : 'blocked', row);
    for (const { code, cause, next } of result.findings) {
      assert.ok(cause && next, row);
      if (Object.hasOwn(CAUSES, code)) assert.equal(cause, CAUSES[code], row);
    }
    if (state === 'prepared')
      assert.match(
        String(result.detail.next),
        /temrax-check\.ruleset\.json.*temrax-main\.ruleset\.json/u,
      );
  }
});

test('rules of several rulesets count together, and those of others do not matter', async () => {
  const foreign = workflow({ path: '.github/workflows/scan.yml', repository_id: 7 });
  const actor = { actor_id: 5, actor_type: 'Team', bypass_mode: 'always' };
  const pattern = { type: 'commit_message_pattern', parameters: {} };
  for (const [name, rules, state, codes] of [
    ['another required file beside it', { organization: [foreign, workflow()] }, 'enforced_pr', []],
    [
      'only that other file',
      { organization: [foreign] },
      'incomplete',
      ['required_workflow_missing'],
    ],
    [
      'that other file and nothing of ours',
      { organization: [foreign], repository: [review(), ...kept] },
      'prepared',
      [],
    ],
    [
      'an exception from another required file of this repository',
      {
        organization: [workflow({ path: '.github/workflows/scan.yml' })],
        repository: [workflow(), review(), ...kept, check()],
        rulesets: { [ORG_RULESET]: { bypass_actors: [actor] } },
      },
      'enforced_pr',
      [],
    ],
    [
      'a queue that lands red entries beside the tests of pull requests',
      { repository: [review(), ...kept, check(), queue('HEADGREEN')] },
      'mismatch',
      ['queue_not_all_green'],
    ],
    [
      'the check bound in one rule and strict in another',
      { repository: [review(), ...kept, check(false), check(true, null)] },
      'enforced_pr',
      [],
    ],
    [
      'the up-to-date branch of another check',
      { repository: [review(), ...kept, check(false), check(true, 15368, 'build')] },
      'incomplete',
      ['up_to_date_missing'],
    ],
    [
      'fields that GitHub may leave out',
      { organization: [workflow({ sha: null }, { do_not_enforce_on_create: undefined })] },
      'enforced_pr',
      [],
    ],
    [
      'no branch at all',
      { organization: [workflow({ ref: undefined })] },
      'mismatch',
      ['required_workflow_unbound'],
    ],
    [
      'an exception of the organization',
      { rulesets: { [ORG_RULESET]: { bypass_actors: [actor] } } },
      'exception',
      ['bypass'],
    ],
    [
      'an exception from the check alone',
      {
        organization: [workflow(), review(), ...kept],
        repository: [check()],
        rulesets: { [REPO_RULESET]: { bypass_actors: [actor] } },
      },
      'exception',
      ['bypass'],
    ],
    [
      'an exception from the pull request alone',
      {
        organization: [workflow(), check()],
        repository: [review(), ...kept],
        rulesets: { [REPO_RULESET]: { bypass_actors: [actor] } },
      },
      'exception',
      ['bypass'],
    ],
    [
      'an exception for the reader alone',
      { rulesets: { [ORG_RULESET]: { current_user_can_bypass: 'pull_requests_only' } } },
      'exception',
      ['bypass'],
    ],
    [
      'an exception from a rule that is none of these',
      {
        organization: [pattern],
        repository: [workflow(), review(), ...kept, check()],
        rulesets: { [ORG_RULESET]: { bypass_actors: [actor] } },
      },
      'enforced_pr',
      [],
    ],
    [
      'a rule that does not hold for a new main',
      { organization: [workflow({}, { do_not_enforce_on_create: true })] },
      'mismatch',
      ['required_workflow_exempt'],
    ],
  ] as const) {
    const result = await teamCheck(answersOf(rules));
    assert.equal(result.detail.state, state, name);
    assert.deepEqual(result.codes, codes, name);
    assert.equal(result.reason, codes[0] ?? (state === 'prepared' ? state : null), name);
  }
});

test('an answer that cannot be read never counts as protection', async () => {
  const { parameters } = check();
  const odd = { ...parameters, strict_required_status_checks_policy: 'true' };
  for (const [name, rules, read] of [
    ['access refused', { access: failed('Forbidden') }, 'access'],
    ['access of an unknown form', { access: ok({ level: 'organization' }) }, 'access'],
    [
      'a flag that is none',
      { repository: [review(), ...kept, { type: 'required_status_checks', parameters: odd }] },
      'rules',
    ],
    ['a ruleset of another ID', { rulesets: { [ORG_RULESET]: { id: 1 } } }, 'ruleset'],
  ] as const) {
    const result = await teamCheck(answersOf(rules));
    assert.equal(result.detail.state, 'unreadable', name);
    assert.equal(result.reason, 'settings_unreadable', name);
    assert.equal((result.detail.findings as { read: string }[])[0]!.read, read, name);
  }
});

test('the switch of the base decides, and without a repository doctor says that it did not look', async () => {
  const pullRequest = withTeam('workflow-pr');
  const group = withTeam('workflow-queue');
  for (const [configurations, expected] of [
    [[pullRequest, group], 'workflow-queue'],
    [[group, pullRequest], 'workflow-pr'],
    [[single, pullRequest], 'workflow-pr'],
    [[pullRequest, single], 'workflow-pr'],
  ] as const)
    assert.equal((await teamCheck(answersOf(), configurations)).detail.teamCheck, expected);
  const [asked] = await platformChecks({} as Host, null, [pullRequest]);
  assert.match(
    String(asked!.detail.next),
    /--vcs github --gh <file> --repository-name <owner\/name>/u,
  );
  assert.deepEqual(
    [asked!.id, asked!.status, asked!.reason],
    ['team.check', 'not_run', 'not_requested'],
  );
  const heavy = Object.assign({}, single, { operation: { mode: 'team' } }) as EffectiveConfig;
  const { checks: conflict } = await doctor(answersOf(), [heavy, pullRequest]);
  assert.deepEqual(
    conflict.map(({ id, reason }) => [id, reason]),
    [['team.check', 'team_check_mode_conflict']],
  );
  for (const [exit, reason] of [
    [1, 'gh_sign_in_required'],
    [null, 'platform_unavailable'],
  ] as const) {
    const { checks, calls } = await doctor(answersOf(), [pullRequest], exit);
    assert.deepEqual(
      checks.map((item) => [item.id, item.status, item.reason]),
      [['team.check', 'blocked', reason]],
    );
    assert.equal(calls.length, 0);
  }
});

// The two GitHub ruleset shapes that team setup writes (`temrax-check` and `temrax-main`),
// checked end-to-end through the `temrax doctor` CLI command.
function setupOrganizationRules(repositoryId: number): Rule[] {
  return [
    {
      type: 'workflows',
      parameters: {
        do_not_enforce_on_create: false,
        workflows: [
          {
            repository_id: repositoryId,
            path: '.github/workflows/temrax.yml',
            ref: 'refs/heads/main',
          },
        ],
      },
    },
  ];
}

function setupRepositoryRules(mode: TeamCheck): Rule[] {
  const modeRule: Rule =
    mode === 'workflow-queue'
      ? {
          type: 'merge_queue',
          parameters: {
            check_response_timeout_minutes: 60,
            grouping_strategy: 'ALLGREEN',
            max_entries_to_build: 5,
            max_entries_to_merge: 5,
            merge_method: 'SQUASH',
            min_entries_to_merge: 1,
            min_entries_to_merge_wait_minutes: 5,
          },
        }
      : {
          type: 'required_status_checks',
          parameters: {
            do_not_enforce_on_create: false,
            required_status_checks: [{ context: 'temrax', integration_id: 15368 }],
            strict_required_status_checks_policy: true,
          },
        };
  return [
    {
      type: 'pull_request',
      parameters: {
        allowed_merge_methods: ['merge', 'squash', 'rebase'],
        dismiss_stale_reviews_on_push: true,
        require_code_owner_review: true,
        require_last_push_approval: false,
        required_approving_review_count: 0,
        required_review_thread_resolution: false,
      },
    },
    { type: 'non_fast_forward' },
    { type: 'deletion' },
    modeRule,
  ];
}

for (const mode of ['workflow-pr', 'workflow-queue'] as const)
  test(`the doctor CLI command confirms the team rulesets (${mode})`, async (t) => {
    const world = makeWorld(t, { config: { schemaVersion: 10, teamCheck: mode } });
    git(world.repository, ['remote', 'add', 'origin', 'https://github.com/temrax/temrax.git']);
    const imported = {
      organization: setupOrganizationRules(REPOSITORY_ID),
      repository: setupRepositoryRules(mode),
    };
    const answer = async (rules: Rules) => {
      const { runner } = fakeGh(answersOf(rules));
      const github = () => ({
        run: async (...args: Parameters<typeof runner.run>) =>
          args[0].includes('/user') ? { exit: 0, stdout: new Uint8Array() } : runner.run(...args),
      });
      await run(
        [
          'doctor',
          '--verify-repository',
          world.repository,
          '--vcs',
          'github',
          '--gh',
          process.execPath,
          '--repository-name',
          'temrax/temrax',
        ],
        { ...world.host, github },
      );
      const { checks } = JSON.parse(world.lines.at(-1)!) as {
        checks: { id: string; status: string; detail: Record<string, unknown> }[];
      };
      assert.equal(
        checks.some(({ id }) => id === 'vcs.github.settings'),
        false,
      );
      return checks.find(({ id }) => id === 'team.check')!;
    };
    const access = ok({ access_level: 'organization' });
    const { status, detail } = await answer({ ...imported, access });
    assert.equal(status, 'passed', JSON.stringify(detail));
    assert.equal(
      detail.sentence,
      mode === 'workflow-pr' ? SENTENCES.enforced_pr : SENTENCES.enforced_queue,
    );

    // Asking for a person's approval on every pull request still passes.
    const [pulls, ...others] = imported.repository;
    const parameters = {
      ...(pulls!.parameters as Record<string, unknown>),
      required_approving_review_count: 1,
    };
    const stricter = { ...imported, repository: [{ ...pulls!, parameters }, ...others], access };
    assert.equal((await answer(stricter)).status, 'passed');
    // A workflow in another repository blocks with `other_repository`, and a missing org rule blocks.
    const elsewhere = setupOrganizationRules(7);
    const wrong = await answer({ ...imported, organization: elsewhere, access });
    assert.equal(wrong.status, 'blocked');
    const [finding] = wrong.detail.findings as { binding: string }[];
    assert.equal(finding!.binding, 'other_repository');
    assert.equal((await answer({ ...imported, organization: [], access })).status, 'blocked');
  });

test('a rate limit is named under the check of the team, at the sign-in and at the rules', async () => {
  const limited = { exit: 1, stdout: new Uint8Array(), failure: 'rate_limit' as const };
  const retryAfter = '2027-01-02T13:00:00Z';
  for (const atSignIn of [true, false]) {
    const { runner } = fakeGh(answersOf());
    const host = {
      github: () => ({
        run: async (...args: Parameters<typeof runner.run>) => {
          if (args[0].includes('/user') === atSignIn) return { ...limited, retryAfter };
          return atSignIn ? runner.run(...args) : { exit: 0, stdout: new Uint8Array() };
        },
      }),
    } as unknown as Host;
    const [check, ...more] = await platformChecks(host, { gh: 'gh', repository: 'temrax/temrax' }, [
      withTeam('workflow-pr'),
    ]);
    assert.deepEqual(more, []);
    assert.deepEqual(check, {
      id: 'team.check',
      status: 'blocked',
      reason: 'rate_limited',
      detail: { retryAfter },
    });
  }
});
