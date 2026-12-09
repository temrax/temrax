// The subject of a run of the required workflow: which event, from which source, on which commit.
// Everything here is read from the run's environment, its event file, the active rules of `main`
// and Git; each is read exactly. A queue run checks the event, its source against the active rule
// entry, its commit against the merge group, and the commit's one parent. A pull request run checks
// the event, its source and the base branch. Membership in the queue and the tree of the merge are
// the pinned gate's checks, not the wrapper's.

import { isRecord } from './json.ts';
import { REQUIRED_PATH } from './workflow.ts';

export const MAIN_REF = 'refs/heads/main';
const COMMIT = /^[0-9a-f]{40}$/u;
const RULES_PAGE = 100;
const ENTRY_KEYS = new Set(['path', 'repository_id', 'ref', 'sha']);

export type SubjectReason =
  | 'subject_event'
  | 'subject_base'
  | 'subject_head'
  | 'subject_parents'
  | 'rules_unreadable'
  | 'source_unbound'
  | 'source_ambiguous'
  | 'source_ref'
  | 'source_sha';

/** One entry of a `workflows` rule: the file, its repository, its ref and, if pinned, a commit. */
export interface WorkflowEntry {
  readonly repositoryId: number;
  readonly path: string;
  readonly ref: string;
  readonly sha: string | null;
}

/** The read of the active rules of `main`: their `workflows` entries, or unreadable. */
export type RulesRead =
  | { readonly kind: 'read'; readonly entries: readonly WorkflowEntry[] }
  | { readonly kind: 'unreadable' };

/**
 * The `workflows` entries of the active rules of `main`. A list that fills its page, a rule without
 * a type, or a `workflows` rule or entry of another form makes the rules unreadable. An entry has
 * exactly `path`, `repository_id`, `ref` and, when pinned to a commit, `sha` (absent or null when
 * not).
 */
export function workflowEntries(rules: unknown): RulesRead {
  const unreadable = { kind: 'unreadable' } as const;
  if (!Array.isArray(rules) || rules.length >= RULES_PAGE) return unreadable;
  const entries: WorkflowEntry[] = [];
  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule.type !== 'string') return unreadable;
    if (rule.type !== 'workflows') continue;
    const list = isRecord(rule.parameters) ? rule.parameters.workflows : undefined;
    if (!Array.isArray(list)) return unreadable;
    for (const entry of list) {
      if (!isRecord(entry) || !Object.keys(entry).every((key) => ENTRY_KEYS.has(key)))
        return unreadable;
      const { path, repository_id: repositoryId, ref } = entry;
      const sha = entry.sha ?? null;
      if (
        typeof path !== 'string' ||
        typeof repositoryId !== 'number' ||
        !Number.isSafeInteger(repositoryId) ||
        typeof ref !== 'string' ||
        (sha !== null && (typeof sha !== 'string' || !COMMIT.test(sha)))
      )
        return unreadable;
      entries.push({ repositoryId, path, ref, sha: sha as string | null });
    }
  }
  return { kind: 'read', entries };
}

/** The run's environment as the subject checks read it. */
export interface RunEnvironment {
  readonly eventName: string;
  /** `owner/name`. */
  readonly repository: string;
  readonly repositoryId: string;
  readonly workflowRef: string;
  /** S: the commit the workflow file and the wrapper come from. */
  readonly workflowSha: string;
  /** X: the commit under test (the merge group commit, or the pull request's merge commit). */
  readonly sha: string;
}

/** What Git answers for the subject. */
export interface SubjectGit {
  /** The parents of a commit. */
  parents(commit: string): readonly string[];
  /** Whether `older` is `newer` or one of its ancestors. */
  isAncestor(older: string, newer: string): boolean;
  /** The commit `main` names at origin now, as fetched by the run. */
  readonly mainTip: string;
}

/** The source check (subject check 2): the run's workflow ref and commit against the active entry. */
function sourceReasons(
  run: RunEnvironment,
  rules: RulesRead,
  expectedSha: (pinned: string | null) => boolean,
): SubjectReason[] {
  let entry: { ref: string; sha: string | null };
  const reasons: SubjectReason[] = [];
  if (rules.kind === 'unreadable') {
    // The fallback binding: the fixed pair, `main` and no commit.
    reasons.push('rules_unreadable');
    entry = { ref: MAIN_REF, sha: null };
  } else {
    const own = rules.entries.filter(
      (candidate) =>
        String(candidate.repositoryId) === run.repositoryId && candidate.path === REQUIRED_PATH,
    );
    if (own.length === 0) return ['source_unbound'];
    if (own.length > 1) return ['source_ambiguous'];
    entry = own[0]!;
  }
  if (run.workflowRef !== `${run.repository}/${REQUIRED_PATH}@${entry.ref}`)
    reasons.push('source_ref');
  if (!expectedSha(entry.sha)) reasons.push('source_sha');
  return reasons;
}

/** The merge group of a queue run's event file, read exactly. */
export interface MergeGroup {
  readonly baseRef: unknown;
  readonly baseSha: string;
  readonly headSha: string;
}

export function mergeGroupOf(event: unknown): MergeGroup {
  const group = isRecord(event) ? event.merge_group : undefined;
  if (!isRecord(group)) throw new Error('the event file names no merge group');
  const { base_sha: baseSha, head_sha: headSha } = group;
  if (typeof baseSha !== 'string' || !COMMIT.test(baseSha))
    throw new Error('the merge group base is not a full commit');
  if (typeof headSha !== 'string' || !COMMIT.test(headSha))
    throw new Error('the merge group head is not a full commit');
  return { baseRef: group.base_ref, baseSha, headSha };
}

/** Subject checks 1 to 4 of a queue run. */
export function queueSubject(
  run: RunEnvironment,
  group: MergeGroup,
  rules: RulesRead,
  git: SubjectGit,
): SubjectReason[] {
  const reasons: SubjectReason[] = [];
  if (run.eventName !== 'merge_group' || group.baseRef !== MAIN_REF) reasons.push('subject_event');
  reasons.push(
    ...sourceReasons(run, rules, (pinned) => run.workflowSha === (pinned ?? group.baseSha)),
  );
  if (run.sha !== group.headSha) reasons.push('subject_head');
  const parents = git.parents(run.sha);
  if (parents.length !== 1 || parents[0] !== group.baseSha) reasons.push('subject_parents');
  return reasons;
}

/** The base branch a pull request run's event file names. */
export function pullRequestBaseOf(event: unknown): unknown {
  const pullRequest = isRecord(event) ? event.pull_request : undefined;
  if (!isRecord(pullRequest)) throw new Error('the event file names no pull request');
  return isRecord(pullRequest.base) ? pullRequest.base.ref : undefined;
}

/**
 * The checks of a pull request run: the event, the base branch `main`, and the source. Under a pin
 * to a commit the workflow commit is that commit; under the branch pin it is a commit of `main`.
 */
export function pullRequestSubject(
  run: RunEnvironment,
  base: unknown,
  rules: RulesRead,
  git: SubjectGit,
): SubjectReason[] {
  const reasons: SubjectReason[] = [];
  if (run.eventName !== 'pull_request') reasons.push('subject_event');
  if (base !== 'main') reasons.push('subject_base');
  reasons.push(
    ...sourceReasons(run, rules, (pinned) =>
      pinned !== null ? run.workflowSha === pinned : git.isAncestor(run.workflowSha, git.mainTip),
    ),
  );
  return reasons;
}
