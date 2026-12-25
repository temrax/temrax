// Answers of the GitHub REST API for the narrow `doctor` check, recorded read only from this
// repository on 2026-12-10 (`gh api -X GET`), trimmed to the fields around those the check reads
// (node IDs and links left out), and a fake `gh` that answers only GETs of known paths.
import type { GitHubRunner } from '../../src/index.ts';

export const REPOSITORY_ID = 1477678189;
export const ORG_RULESET = 29106318;
export const REPO_RULESET = 28387440;

export const repositoryAnswer = () => ({
  id: REPOSITORY_ID,
  name: 'temrax',
  full_name: 'temrax/temrax',
  private: false,
  default_branch: 'main',
});

const source = (id: number) =>
  id === ORG_RULESET
    ? { ruleset_source_type: 'Organization', ruleset_source: 'temrax', ruleset_id: id }
    : { ruleset_source_type: 'Repository', ruleset_source: 'temrax/temrax', ruleset_id: id };

export const workflowsRule = () => ({
  type: 'workflows',
  parameters: {
    do_not_enforce_on_create: false,
    workflows: [
      {
        repository_id: REPOSITORY_ID,
        path: '.github/workflows/queue-gate.yml',
        ref: 'refs/heads/main',
      } as Record<string, unknown>,
    ],
  },
});

export const pullRequestRule = () => ({
  type: 'pull_request',
  parameters: {
    required_approving_review_count: 0,
    dismiss_stale_reviews_on_push: false,
    required_reviewers: [],
    require_code_owner_review: false,
    dismissal_restriction: { enabled: false, allowed_actors: [] },
    require_last_push_approval: false,
    required_review_thread_resolution: false,
    require_extra_approval_for_unattributed_changes: true,
    allowed_merge_methods: ['squash'],
  },
});

export const statusChecksRule = () => ({
  type: 'required_status_checks',
  parameters: {
    strict_required_status_checks_policy: false,
    do_not_enforce_on_create: false,
    required_status_checks: [
      { context: 'ci-gate', integration_id: 15368 } as Record<string, unknown>,
    ],
  },
});

export const mergeQueueRule = () => ({
  type: 'merge_queue',
  parameters: {
    merge_method: 'SQUASH',
    max_entries_to_build: 1,
    min_entries_to_merge: 1,
    max_entries_to_merge: 1,
    min_entries_to_merge_wait_minutes: 5,
    grouping_strategy: 'ALLGREEN',
    check_response_timeout_minutes: 25,
  },
});

/** The repository-level rules of `main` without their source fields, in the recorded order. */
export const repositoryRules = () => [
  pullRequestRule(),
  { type: 'non_fast_forward' },
  { type: 'deletion' },
  statusChecksRule(),
  mergeQueueRule(),
];

/** `/repos/temrax/temrax/rules/branches/main`, as recorded: every active rule with its source. */
export const rulesAnswer = (
  organization: readonly Record<string, unknown>[] = [workflowsRule()],
  repository: readonly Record<string, unknown>[] = repositoryRules(),
) => [
  ...organization.map((rule) => ({ ...rule, ...source(ORG_RULESET) })),
  ...repository.map((rule) => ({ ...rule, ...source(REPO_RULESET) })),
];

/** `/repos/temrax/temrax/rulesets/<id>`, as recorded. */
export const rulesetAnswer = (id: number, fields: Record<string, unknown> = {}) => ({
  id,
  name: id === ORG_RULESET ? 'temrax-queue-gate' : 'main',
  target: 'branch',
  source_type: id === ORG_RULESET ? 'Organization' : 'Repository',
  source: id === ORG_RULESET ? 'temrax' : 'temrax/temrax',
  enforcement: 'active',
  conditions: {
    ref_name: {
      exclude: [],
      include: [id === ORG_RULESET ? '~DEFAULT_BRANCH' : 'refs/heads/main'],
    },
  },
  rules: id === ORG_RULESET ? [workflowsRule()] : repositoryRules(),
  created_at: '2026-11-30T12:38:14.971+01:00',
  updated_at: '2026-12-06T16:43:43.821+01:00',
  bypass_actors: [],
  current_user_can_bypass: 'never',
  ...fields,
});

/** One answer: the text `gh` prints and its exit (`null`: the call did not complete). */
export interface Answer {
  readonly exit: number | null;
  readonly text: string;
}

export const ok = (document: unknown): Answer => ({ exit: 0, text: JSON.stringify(document) });
export const failed = (status = 'Not Found'): Answer => ({
  exit: 1,
  text: JSON.stringify({ message: status, status: '404' }),
});

/** The paths the check reads for this repository. */
export const PATHS = {
  repository: '/repos/temrax/temrax',
  rules: '/repos/temrax/temrax/rules/branches/main?per_page=100',
  ruleset: (id: number) => `/repos/temrax/temrax/rulesets/${id}`,
};

/** The recorded answers of the configured settings, by path. */
export const configured = (): Map<string, Answer> =>
  new Map([
    [PATHS.repository, ok(repositoryAnswer())],
    [PATHS.rules, ok(rulesAnswer())],
    [PATHS.ruleset(ORG_RULESET), ok(rulesetAnswer(ORG_RULESET))],
    [PATHS.ruleset(REPO_RULESET), ok(rulesetAnswer(REPO_RULESET))],
  ]);

/**
 * A fake `gh` that answers a GET of a known path from `answers` and refuses anything else: another
 * method, another host or an unknown path fails the test. `calls` records every argument vector.
 */
export function fakeGh(answers: ReadonlyMap<string, Answer>) {
  const calls: (readonly string[])[] = [];
  const runner: GitHubRunner = {
    async run(args) {
      calls.push(args);
      const [api, hostFlag, host, method, verb, maybeInclude, maybePath] = args;
      const withInclude = args.length === 7 && maybeInclude === '--include';
      const path = withInclude ? maybePath : maybeInclude;
      if (
        !(args.length === 6 || withInclude) ||
        api !== 'api' ||
        hostFlag !== '--hostname' ||
        host !== 'github.com' ||
        method !== '-X' ||
        verb !== 'GET'
      )
        throw new Error(`not a read: ${args.join(' ')}`);
      const answer = answers.get(path!);
      if (answer === undefined) throw new Error(`unknown path: ${path}`);
      return { exit: answer.exit, stdout: new TextEncoder().encode(answer.text) };
    },
  };
  return { runner, calls };
}
