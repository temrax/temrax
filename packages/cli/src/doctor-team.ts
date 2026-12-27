// What doctor says about the check of a team: whether GitHub enforces it as `teamCheck` expects, what is
// wrong and what to do. The comparison itself is `readTeamRules` of `@temrax/vcs-github`.
import { teamCheck, type EffectiveConfig } from '@temrax/core/config';
import {
  readTeamRules,
  type GitHubRunner,
  type TeamCheck,
  type TeamFinding,
  type TeamRulesReport,
  type TeamState,
} from '@temrax/vcs-github';
import type { Check } from './doctor.ts';
import { singleUserOnly } from './github-site.ts';

export const TEAM_CHECK = 'team.check';

/** The first sentence of each state. None says that a change is tested while a finding stands. */
const SENTENCES: Readonly<Record<Exclude<TeamState, 'incomplete'>, string>> = {
  prepared: 'The files are on main, but the check is not required yet.',
  enforced_pr:
    'Every pull request is tested on the state that lands, and GitHub requires an up-to-date branch.',
  enforced_queue: 'Every group of the merge queue is tested before it lands.',
  mismatch: 'Error: the rules on GitHub do not match the setup:',
  exception: 'Error: this rule lets somebody merge without the check:',
  unreadable:
    'The protection is not confirmed: the rules or their list of excepted actors cannot be read with your account.',
};
const WITHOUT_WORKFLOW =
  'Error: only the check is required, not the workflow file of main. A change could alter its own check.';
const WITHOUT_CHECK =
  'Error: a workflow is required, but the check temrax is not, so GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.';
const WITHOUT_UP_TO_DATE =
  'Error: the check is required, but GitHub does not require an up-to-date branch. A pull request behind main can land on a state that was never tested.';

export function teamSentence({ state, findings }: TeamRulesReport): string {
  if (state !== 'incomplete') return SENTENCES[state];
  const has = (wanted: TeamFinding['code']) => findings.some(({ code }) => code === wanted);
  if (has('required_workflow_missing')) return WITHOUT_WORKFLOW;
  return has('check_missing') ? WITHOUT_CHECK : WITHOUT_UP_TO_DATE;
}

interface Advice {
  readonly cause: string;
  readonly next: string;
}

const RULES = 'the rules of this repository (Settings, Rulesets)';
const ORGANIZATION_RULE = 'the ruleset temrax-check of the organization';
const IMPORT_CHECK =
  'Let an owner of the organization import temrax-check.ruleset.json (Settings, Repository, Rulesets).';
const CLASSIC =
  'A classic branch protection rule is not read here. Put the setting into a ruleset.';
const IMPORT_MAIN = `Import temrax-main.ruleset.json in ${RULES}.`;

const PATHS_PAST: Readonly<Record<'pull_request' | 'non_fast_forward' | 'deletion', Advice>> = {
  pull_request: {
    cause: 'main can change without a pull request.',
    next: `Turn on "Require a pull request before merging" in ${RULES}. ${CLASSIC}`,
  },
  non_fast_forward: {
    cause: 'A forced push can replace what is on main.',
    next: `Turn on "Block force pushes" in ${RULES}.`,
  },
  deletion: {
    cause: 'main can be deleted and created again.',
    next: `Turn on "Restrict deletions" in ${RULES}.`,
  },
};

const BINDINGS = {
  other_file: 'The rule requires another file than .github/workflows/temrax.yml.',
  other_repository: 'The rule takes the file from another repository.',
  other_ref: 'The rule takes the file from another branch than main.',
  fixed_commit: 'The rule takes the file from a fixed commit, so a change on main never counts.',
} as const;

const READS = {
  repository: 'GitHub did not show this repository.',
  rules: 'GitHub did not show the rules of main.',
  ruleset: 'GitHub did not show one of the rulesets.',
  access: 'GitHub did not show who may use the workflows of this private repository.',
} as const;

/** One line of cause and one next step for each finding. */
export function teamAdvice(finding: TeamFinding): Advice {
  switch (finding.code) {
    case 'settings_unreadable':
      return {
        cause: READS[finding.read],
        next: 'Run this again with an account that administers the repository. "gh auth status" shows the present one.',
      };
    case 'bypass_unreadable':
      return {
        cause: `GitHub shows whom the ruleset "${finding.name}" excepts only to somebody who may change it.`,
        next: 'Let an administrator of the repository run this, or an owner of the organization for its ruleset.',
      };
    case 'bypass':
      return {
        cause: `The ruleset "${finding.name}" has entries in its bypass list.`,
        next: 'Remove them. For an emergency add one, and remove it afterwards.',
      };
    case 'required_workflow_missing':
      return {
        cause: 'No rule of the organization requires .github/workflows/temrax.yml of main.',
        next: IMPORT_CHECK,
      };
    case 'required_workflow_unbound':
      return {
        cause: BINDINGS[finding.binding],
        next: `Set this repository, .github/workflows/temrax.yml and the branch main in ${ORGANIZATION_RULE}.`,
      };
    case 'required_workflow_exempt':
      return {
        cause: 'The rule does not hold when main is created.',
        next: `Set do_not_enforce_on_create to false in ${ORGANIZATION_RULE}.`,
      };
    case 'check_missing':
      return {
        cause: 'temrax is no required status check of main.',
        next: `${IMPORT_MAIN} ${CLASSIC}`,
      };
    case 'up_to_date_missing':
      return {
        cause: 'The required status check temrax also passes for a branch behind main.',
        next: `Turn on "Require branches to be up to date before merging" beside it in ${RULES}.`,
      };
    case 'check_unbound':
      return {
        cause:
          'The status check temrax is not bound to GitHub Actions, so another app can report it.',
        next: `Choose GitHub Actions as its source in ${RULES}.`,
      };
    case 'queue_missing':
      return {
        cause: 'teamCheck is "workflow-queue", but main has no merge queue, so no test runs.',
        next: `Turn on "Require merge queue" in ${RULES}. To work without a queue, set teamCheck to "workflow-pr".`,
      };
    case 'queue_not_all_green':
      return {
        cause: 'The merge queue lands a group when only its last entry passes.',
        next: `Let every entry of the queue pass the required checks (grouping strategy ALLGREEN) in ${RULES}.`,
      };
    case 'direct_path':
      return PATHS_PAST[finding.rule];
    case 'code_owner_review_missing':
      return {
        cause: 'A change to the files of the check needs no approval.',
        next: `Turn on "Require review from Code Owners" in ${RULES}.`,
      };
    case 'actions_access_missing':
      return {
        cause:
          'This private repository does not share its workflows with the organization, which the rule needs.',
        next: 'Choose "Accessible from repositories in the organization" (Settings, Actions, General, Access).',
      };
  }
}

/** The switch of the base, which comes last, or else the one of the installed configuration. */
export function teamCheckOf(configurations: readonly EffectiveConfig[]): TeamCheck | null {
  return configurations.map(teamCheck).findLast((value) => value !== undefined) ?? null;
}

/** Without a repository on GitHub to ask about, doctor says that it did not look. */
export function teamNotAsked(teamCheck: TeamCheck): Check {
  const next =
    'Add "--vcs github --gh <file> --repository-name <owner/name>" to compare the rules on GitHub.';
  return {
    id: TEAM_CHECK,
    status: 'not_run',
    reason: 'not_requested',
    detail: { teamCheck, next },
  };
}

export async function teamRulesCheck(
  repository: string,
  runner: GitHubRunner,
  teamCheck: TeamCheck,
  host: string,
): Promise<Check> {
  singleUserOnly(host, 'Team mode');
  const report = await readTeamRules({ repository, runner, host }, teamCheck);
  const { state } = report;
  const isEnforced = state === 'enforced_pr' || state === 'enforced_queue';
  return {
    id: TEAM_CHECK,
    status: isEnforced ? 'passed' : 'blocked',
    reason: isEnforced ? null : (report.findings[0]?.code ?? state),
    detail: {
      sentence: teamSentence(report),
      state,
      findings: report.findings.map((finding) => ({ ...finding, ...teamAdvice(finding) })),
      ...(state === 'prepared' ? { next: `${IMPORT_CHECK} ${IMPORT_MAIN}` } : {}),
      teamCheck,
      repository,
      target: 'main',
    },
  };
}
