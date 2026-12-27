// Compares the rules GitHub enforces on `main` with what a team's `teamCheck` expects, read only. GitHub
// starts the workflow file of `main` by a rule of the organization, and a second rule makes sure that
// the state it tested is the one that lands. See docs/design/vcs-github.md.
// Code-owner review checks the active ruleset requirement on `refs/heads/main` only; `.github/CODEOWNERS`
// updates and precedence stay outside this read-only ruleset check.
import { adapterOptions, platformTarget } from './github.ts';
import {
  ACTIONS_APP,
  activeRules,
  BLOCKING_RULES,
  bypassOf,
  get,
  isId,
  isObject,
  readRuleAnswers,
} from './settings.ts';
import type { Json, QueueSettingsAnswers, QueueSettingsOptions } from './settings.ts';

/** `workflow-pr` tests every pull request, `workflow-queue` every group of the merge queue. */
export type TeamCheck = 'workflow-pr' | 'workflow-queue';

export type TeamState =
  | 'prepared'
  | 'enforced_pr'
  | 'enforced_queue'
  | 'incomplete'
  | 'mismatch'
  | 'exception'
  | 'unreadable';

/** One difference between the rules and the setup, with what it concerns. */
export type TeamFinding =
  | {
      readonly code: 'settings_unreadable';
      readonly read: 'repository' | 'rules' | 'ruleset' | 'access';
      readonly ruleset?: number;
    }
  | {
      readonly code: 'required_workflow_unbound';
      readonly binding: 'other_file' | 'other_repository' | 'other_ref' | 'fixed_commit';
      readonly ruleset: number;
    }
  | { readonly code: 'required_workflow_exempt'; readonly ruleset: number }
  | { readonly code: 'direct_path'; readonly rule: (typeof BLOCKING_RULES)[number] }
  | {
      readonly code: 'bypass' | 'bypass_unreadable';
      readonly ruleset: number;
      readonly name: string;
    }
  | {
      readonly code:
        | 'required_workflow_missing'
        | 'check_missing'
        | 'up_to_date_missing'
        | 'check_unbound'
        | 'queue_missing'
        | 'queue_not_all_green'
        | 'code_owner_review_missing'
        | 'actions_access_missing';
    };

export interface TeamRulesReport {
  readonly state: TeamState;
  readonly findings: readonly TeamFinding[];
}

/** The answers as the API gave them; `null` for a read that failed. */
export interface TeamAnswers extends QueueSettingsAnswers {
  /** Who may use the actions of the repository. Only a private repository has this answer. */
  readonly access: unknown;
}

const WORKFLOW = '.github/workflows/temrax.yml';
const JOB = 'temrax';
const MAIN = 'refs/heads/main';

class UnreadableRule extends Error {}

function read<T>(value: unknown, isRight: (value: unknown) => value is T): T {
  if (!isRight(value)) throw new UnreadableRule();
  return value;
}
const isText = (value: unknown): value is string => typeof value === 'string';
const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';
const isList = (value: unknown): value is readonly unknown[] => Array.isArray(value);

/** Reads the rules, read only, and compares them. A call that did not complete throws. */
export async function readTeamRules(
  options: Pick<QueueSettingsOptions, 'repository' | 'runner' | 'host'>,
  teamCheck: TeamCheck,
): Promise<TeamRulesReport> {
  // The workflow file comes from `main`, whatever the default branch is called.
  const platform = adapterOptions(options);
  const { owner, name, host } = platformTarget(platform);
  const answers = await readRuleAnswers({ ...platform, target: 'main' });
  const isPrivate = isObject(answers.repository) && answers.repository.private === true;
  const access = isPrivate
    ? await get(options.runner, host, `/repos/${owner}/${name}/actions/permissions/access`)
    : null;
  return judgeTeamRules({ ...answers, access }, teamCheck);
}

export function judgeTeamRules(answers: TeamAnswers, teamCheck: TeamCheck): TeamRulesReport {
  try {
    return compared(answers, teamCheck);
  } catch (error) {
    if (!(error instanceof UnreadableRule)) throw error;
    return unreadable({ code: 'settings_unreadable', read: 'rules' });
  }
}

const unreadable = (finding: TeamFinding): TeamRulesReport => ({
  state: 'unreadable',
  findings: [finding],
});

function compared(answers: TeamAnswers, teamCheck: TeamCheck): TeamRulesReport {
  const active = activeRules(answers);
  if ('read' in active) return unreadable({ code: 'settings_unreadable', ...active });
  const { repositoryId, rules, rulesets } = active;
  const of = (type: string) => rules.filter((rule) => rule.type === type);
  // An organization can require files of other repositories as well. They say nothing about this one.
  const entries = of('workflows')
    .flatMap(workflowEntries)
    .filter(({ path, repository }) => path === WORKFLOW || repository === repositoryId);
  const checks = of('required_status_checks').flatMap(namedChecks);
  const queues = of('merge_queue');

  const isQueue = teamCheck === 'workflow-queue';
  const second = isQueue ? queues : checks;
  if (entries.length === 0 && second.length === 0) return { state: 'prepared', findings: [] };

  const findings = [
    ...workflowFindings(entries, repositoryId),
    ...(isQueue ? [] : checkFindings(checks)),
    ...(isQueue && queues.length === 0 ? [{ code: 'queue_missing' } as const] : []),
    ...queueFindings(queues),
    ...pathFindings(rules),
    ...exceptionFindings(rulesets, [
      ...entries.filter(({ path, repository }) => path === WORKFLOW && repository === repositoryId),
      ...second,
      ...queues,
      ...BLOCKING_RULES.flatMap((type) => of(type)),
    ]),
    ...accessFindings(answers),
  ];
  const state = stateOf(findings, queues.length > 0);
  return { state: state ?? (isQueue ? 'enforced_queue' : 'enforced_pr'), findings };
}

/** The first that applies. Only without any finding there is none, and the rules hold. */
function stateOf(findings: readonly TeamFinding[], hasQueue: boolean): TeamState | null {
  const left = new Set(findings.map(({ code }) => code));
  const take = (...codes: TeamFinding['code'][]) =>
    codes.map((code) => left.delete(code)).includes(true);
  if (take('required_workflow_missing')) return 'incomplete';
  // With a queue no pull request lands behind `main`, so the check is only a rule that does not match.
  if (!hasQueue && take('check_missing', 'up_to_date_missing')) return 'incomplete';
  if (take('settings_unreadable')) return 'unreadable';
  const isExcepted = take('bypass');
  const isUnread = take('bypass_unreadable');
  if (left.size > 0) return 'mismatch';
  if (isExcepted) return 'exception';
  return isUnread ? 'unreadable' : null;
}

interface WorkflowEntry {
  readonly path: string;
  readonly repository: number;
  readonly ref: unknown;
  readonly sha: unknown;
  readonly isExempt: boolean;
  readonly ruleset_id: unknown;
}

function workflowEntries({ parameters, ruleset_id }: Json): WorkflowEntry[] {
  const { workflows, do_not_enforce_on_create } = read(parameters, isObject);
  const isExempt = read(
    do_not_enforce_on_create === undefined ? false : do_not_enforce_on_create,
    isFlag,
  );
  return read(workflows, isList)
    .map((entry) => read(entry, isObject))
    .map(({ path, repository_id, ref, sha }) => ({
      path: read(path, isText),
      repository: read(repository_id, isId),
      ref,
      sha,
      isExempt,
      ruleset_id,
    }));
}

function workflowFindings(entries: readonly WorkflowEntry[], repositoryId: number): TeamFinding[] {
  if (entries.length === 0) return [{ code: 'required_workflow_missing' }];
  const bindings = entries.map((entry) => bindingOf(entry, repositoryId));
  const right = entries.filter((_, index) => bindings[index] === null);
  if (right.length > 0) {
    if (right.some(({ isExempt }) => !isExempt)) return [];
    return [{ code: 'required_workflow_exempt', ruleset: read(right[0]!.ruleset_id, isId) }];
  }
  // The entry nearest to what is expected says what is wrong.
  const near = Math.max(
    0,
    bindings.findIndex((binding) => binding !== 'other_file'),
  );
  return [
    {
      code: 'required_workflow_unbound',
      binding: bindings[near]!,
      ruleset: read(entries[near]!.ruleset_id, isId),
    },
  ];
}

/** Why an entry is not the workflow file of `main` in this repository; `null` when it is. */
function bindingOf({ path, repository, ref, sha }: WorkflowEntry, repositoryId: number) {
  if (path !== WORKFLOW) return 'other_file';
  if (repository !== repositoryId) return 'other_repository';
  if ((sha ?? null) !== null) return 'fixed_commit';
  return ref === MAIN ? null : 'other_ref';
}

interface NamedCheck {
  readonly isStrict: boolean;
  readonly isBound: boolean;
  readonly ruleset_id: unknown;
}

function namedChecks({ parameters, ruleset_id }: Json): NamedCheck[] {
  const rule = read(parameters, isObject);
  const isStrict = read(rule.strict_required_status_checks_policy, isFlag);
  return read(rule.required_status_checks, isList)
    .map((entry) => read(entry, isObject))
    .filter(({ context }) => read(context, isText) === JOB)
    .map((entry) => ({ isStrict, isBound: entry.integration_id === ACTIONS_APP, ruleset_id }));
}

function checkFindings(checks: readonly NamedCheck[]): TeamFinding[] {
  if (checks.length === 0) return [{ code: 'check_missing' }];
  return [
    ...(checks.some(({ isStrict }) => isStrict) ? [] : [{ code: 'up_to_date_missing' } as const]),
    ...(checks.some(({ isBound }) => isBound) ? [] : [{ code: 'check_unbound' } as const]),
  ];
}

/** A queue counts under either value: it lands groups, and an entry must not hide behind the next one. */
function queueFindings(queues: readonly Json[]): TeamFinding[] {
  const strategies = queues.map(({ parameters }) =>
    read(read(parameters, isObject).grouping_strategy, isText),
  );
  return strategies.every((strategy) => strategy === 'ALLGREEN')
    ? []
    : [{ code: 'queue_not_all_green' }];
}

/** Ways past a pull request, and a pull request that no owner of the check's files has to approve. */
function pathFindings(rules: readonly Json[]): TeamFinding[] {
  const missing = BLOCKING_RULES.filter((type) => !rules.some((rule) => rule.type === type));
  const reviews = rules
    .filter(({ type }) => type === 'pull_request')
    .map(({ parameters }) => read(read(parameters, isObject).require_code_owner_review, isFlag));
  return [
    ...missing.map((rule) => ({ code: 'direct_path', rule }) as const),
    ...(reviews.length > 0 && !reviews.includes(true)
      ? [{ code: 'code_owner_review_missing' } as const]
      : []),
  ];
}

/** Whom the rulesets except that hold one of the rules above. Any other ruleset is the team's affair. */
function exceptionFindings(
  rulesets: ReadonlyMap<number, Json>,
  holding: readonly { readonly ruleset_id?: unknown }[],
): TeamFinding[] {
  return [...rulesets]
    .filter(([id]) => holding.some(({ ruleset_id }) => ruleset_id === id))
    .flatMap(([ruleset, answer]) => {
      const code = bypassOf(answer);
      return code === null ? [] : [{ code, ruleset, name: read(answer.name, isText) }];
    });
}

/** GitHub takes the workflow rule for a private repository only when that shares its workflows. */
function accessFindings({ repository, access }: TeamAnswers): TeamFinding[] {
  if (!read((repository as Json).private, isFlag)) return [];
  if (!isObject(access) || !isText(access.access_level))
    return [{ code: 'settings_unreadable', read: 'access' }];
  return ['organization', 'enterprise'].includes(access.access_level)
    ? []
    : [{ code: 'actions_access_missing' }];
}
