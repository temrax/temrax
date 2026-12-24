// GitHub ruleset JSON shapes for `temrax init --team` (`temrax-check.ruleset.json` and
// `temrax-main.ruleset.json`), matching the importable shapes verified against GitHub.
import { TEAM_WORKFLOW_NAME, TEAM_WORKFLOW_PATH } from './init-team-template.ts';

export const CHECK_RULESET_FILE = 'temrax-check.ruleset.json';
export const MAIN_RULESET_FILE = 'temrax-main.ruleset.json';
export const CHECK_RULESET_NAME = 'temrax-check';
export const MAIN_RULESET_NAME = 'temrax-main';

/** GitHub Actions app integration ID for required status checks. */
const GITHUB_ACTIONS_INTEGRATION_ID = 15368;

export type TeamCheckMode = 'workflow-pr' | 'workflow-queue';

export interface RulesetTarget {
  readonly repositoryId: number;
  readonly owner: string | null;
  readonly mode: TeamCheckMode;
}

/**
 * Organization ruleset (`temrax-check.ruleset.json`): requires `.github/workflows/temrax.yml`
 * at `refs/heads/main` of this repository (by repository id), active, nobody excepted.
 */
export function organizationCheckRuleset({ repositoryId, owner }: RulesetTarget) {
  return {
    name: CHECK_RULESET_NAME,
    target: 'branch',
    source_type: 'Organization',
    ...(owner ? { source: owner } : {}),
    enforcement: 'active',
    conditions: {
      ref_name: {
        exclude: [],
        include: ['~DEFAULT_BRANCH'],
      },
      repository_id: {
        repository_ids: [repositoryId],
      },
    },
    rules: [
      {
        type: 'workflows',
        parameters: {
          do_not_enforce_on_create: false,
          workflows: [
            {
              repository_id: repositoryId,
              path: TEAM_WORKFLOW_PATH,
              ref: 'refs/heads/main',
            },
          ],
        },
      },
    ],
    bypass_actors: [],
  };
}

/**
 * Repository ruleset (`temrax-main.ruleset.json`): pull request with code owner review, no forced
 * update, no deletion, and either the named `temrax` check from GitHub Actions with an up-to-date
 * branch (`workflow-pr`), or a merge queue requiring every entry to pass (`workflow-queue`).
 */
export function repositoryMainRuleset({ mode }: RulesetTarget) {
  const modeRule =
    mode === 'workflow-queue'
      ? {
          type: 'merge_queue',
          parameters: {
            check_response_timeout_minutes: 30,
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
            required_status_checks: [
              {
                context: TEAM_WORKFLOW_NAME,
                integration_id: GITHUB_ACTIONS_INTEGRATION_ID,
              },
            ],
            strict_required_status_checks_policy: true,
          },
        };

  return {
    name: MAIN_RULESET_NAME,
    target: 'branch',
    enforcement: 'active',
    conditions: {
      ref_name: {
        exclude: [],
        include: ['~DEFAULT_BRANCH'],
      },
    },
    rules: [
      {
        type: 'pull_request',
        parameters: {
          allowed_merge_methods: ['merge', 'squash', 'rebase'],
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: true,
          require_last_push_approval: false,
          required_approving_review_count: 1,
          required_review_thread_resolution: false,
        },
      },
      { type: 'non_fast_forward' },
      { type: 'deletion' },
      modeRule,
    ],
    bypass_actors: [],
  };
}
