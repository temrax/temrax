// The recheck (REQ-VERIFY-009): whether a green record applies to a merge commit, decided without
// execution. It has no slot API and starts no step; it reads Git, the stores and the green run's
// journal, and asks the stack adapter bound to the merge tree only `layout` and `affected`. A move
// of the base holds only when no moved path has a test impact; anything else is stale.
import type { EvidenceStore, StackAdapter } from '@temrax/core/evidence';
import type { BasePlan, GreenRecord } from '@temrax/schema/verify';
import type { ApprovalStore } from './approval-store.ts';
import {
  changedPaths,
  checkSubmodules,
  gitText,
  isAncestor,
  commitsAt,
  treeOf,
  untrustedConfigurationKeys,
  type GitRepository,
} from './git.ts';
import { ruleKindOf } from './guard.ts';

import {
  baseConfiguration,
  checkProvenance,
  verifierLocation,
  type CheckerSource,
} from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';
import { checkGreenBinding, checkGreenRecord } from './green-record.ts';

export interface RecheckInput {
  /** The repository holding the merge commit, its base and the green run's commits; read only. */
  readonly repository: GitRepository;
  /** The approval store holding the green run's plan records. */
  readonly store: ApprovalStore;
  readonly evidence: EvidenceStore;
  /** Absolute folder of the run journals that holds the green run's journal. */
  readonly journal: string;
  /** The green record's digest. */
  readonly green: string;
  /** The merge commit and the base it merges onto, full object IDs. */
  readonly candidate: string;
  readonly base: string;
  /** The trusted stack adapter, bound to the merge commit's tree. */
  readonly adapter: StackAdapter;
  /** The stack adapter and runner plugins that take part, beside the verifier and Git. */
  readonly checkers?: readonly CheckerSource[];
}
export type RecheckReason =
  | 'candidate_source'
  | 'unresolvable_source'
  | 'unsafe_git_configuration'
  | 'green_missing'
  | 'unbound_record'
  | 'uncovered_step'
  | 'receipt_broken'
  | 'unbound_candidate'
  | 'head_not_merged'
  | 'base_not_ancestor'
  | 'moved_own_path'
  | 'tree_mismatch'
  | 'rule_path_moved'
  | 'configuration_changed'
  | 'adapter_refused'
  | 'test_impact';
export type Recheck =
  | {
      readonly outcome: 'holds';
      readonly fullCommands?: true;
      readonly green: GreenRecord;
      /** The paths the base moved by since the green run, sorted. */
      readonly moved: readonly string[];
    }
  | {
      readonly outcome: 'stale';
      readonly reason: RecheckReason;
      /** The paths, keys or step identities the reason names, sorted. */
      readonly detail: readonly string[];
    };

const stale = (
  reason: RecheckReason,
  detail: readonly string[] = [],
): Extract<Recheck, { outcome: 'stale' }> => ({
  outcome: 'stale',
  reason,
  detail: [...detail].sort(),
});

/** Decides whether the green record `input.green` applies to the merge commit `input.candidate`. */
export async function recheck(input: RecheckInput): Promise<Recheck> {
  const refusal = await sourceRefusal(input);
  if (refusal) return refusal;
  const checked = await checkGreenRecord(input, input.green, true);
  if (checked.outcome === 'invalid') return stale(checked.reason, checked.detail);
  return checkCandidate(input, checked.green, checked.plan);
}

/** Delivery checks receipts after admission, against the same fresh history as local inputs. */
export async function deliveryBinding(input: RecheckInput) {
  if (await sourceRefusal(input)) return null;
  const checked = await checkGreenBinding(input, input.green);
  if (checked.outcome === 'invalid') return null;
  const candidate = await checkCandidate(input, checked.green, checked.plan);
  return candidate.outcome === 'holds' ? checked : null;
}

async function sourceRefusal(input: RecheckInput) {
  const { repository } = input;
  try {
    checkProvenance(repository.repository, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: repository.git },
      { role: 'git', location: input.store.git },
      ...(input.checkers ?? []),
    ]);
  } catch (error) {
    if (
      error instanceof VerifyRefusal &&
      (error.code === 'candidate_source' || error.code === 'unresolvable_source')
    )
      return stale(error.code);
    throw error;
  }
  const keys = await untrustedConfigurationKeys(repository);
  if (keys.length > 0) return stale('unsafe_git_configuration', keys);

  return null;
}

async function checkCandidate(
  input: RecheckInput,
  green: GreenRecord,
  plan: BasePlan,
): Promise<Recheck> {
  const { repository } = input;
  const { binding } = green;
  const [verified, candidate, base] = await commitsAt(repository, [
    binding.head,
    input.candidate,
    input.base,
  ]);
  if (verified?.commit !== binding.head || verified.tree !== binding.tree)
    return stale('unbound_record');

  // The merge commit: the green head's tree with the paths the base moved by taken from the base.
  if (
    candidate?.commit !== input.candidate ||
    base?.commit !== input.base ||
    input.candidate.length !== binding.head.length
  )
    return stale('unbound_candidate');
  const { issue } = await checkSubmodules(repository, input.candidate, input.base);
  if (issue) return stale('tree_mismatch', issue.submodules);
  // An equivalent commit can supply the reviewed tree. With a moved base the
  // other parent must still supply it, and every change to that tree is checked below.
  if (candidate.tree !== binding.tree) {
    const parents = (
      await gitText(repository, [
        'rev-list',
        '--parents',
        '--max-count=1',
        '--end-of-options',
        input.candidate,
      ])
    )
      .trim()
      .split(' ')
      .slice(1);
    const other = parents.filter((parent) => parent !== input.base);
    if (
      parents.length !== 2 ||
      other.length !== 1 ||
      (await treeOf(repository, other[0]!)) !== binding.tree
    )
      return stale('head_not_merged');
  }
  // The base is a commit of this repository, so it descends from itself without a difference.
  const isBaseMoved = binding.base !== input.base;
  if (isBaseMoved && !(await isAncestor(repository, binding.base, input.base)))
    return stale('base_not_ancestor');
  const moved = isBaseMoved ? await changedPaths(repository, binding.base, input.base) : [];
  const own = new Set(plan.changed);
  const overlap = moved.filter((path) => own.has(path));
  if (overlap.length > 0) return stale('moved_own_path', overlap);
  const movedSet = new Set(moved);
  const fromHead = await changedPaths(repository, binding.head, input.candidate);
  const fromBase = await changedPaths(repository, input.base, input.candidate);
  const foreign = [
    ...fromHead.filter((path) => !movedSet.has(path)),
    ...fromBase.filter((path) => !own.has(path)),
  ];
  if (foreign.length > 0) return stale('tree_mismatch', [...new Set(foreign)]);
  const impact = await baseChangeImpact(input, moved, plan.configuration);
  return (
    impact ?? {
      outcome: 'holds',
      green,
      moved,
      ...(plan.adapter.name === 'command-full' ? { fullCommands: true as const } : {}),
    }
  );
}

export async function baseChangeImpact(
  input: Pick<RecheckInput, 'repository' | 'base' | 'adapter'>,
  moved: readonly string[],
  expectedConfiguration: string,
) {
  if (moved.length === 0) return null;
  // A move holds only without test impact: no rule path, the same configuration bytes, every moved
  // path mapped, and the adapter names no test, group or unknown path for them.
  const rules = moved.filter((path) => ruleKindOf(path) !== null);
  if (rules.length > 0) return stale('rule_path_moved', rules);
  let configuration: string | null;
  try {
    configuration = (await baseConfiguration(input.repository, input.base)).digest;
  } catch {
    configuration = null;
  }
  if (configuration !== expectedConfiguration) return stale('configuration_changed');
  const layout = await input.adapter.layout(moved);
  if (layout.outcome !== 'answered') return stale('adapter_refused');
  const classes = new Map(layout.output.classes.map((entry) => [entry.path, entry.class]));
  if (classes.size !== moved.length || moved.some((path) => !classes.has(path)))
    return stale('adapter_refused');
  const unmapped = moved.filter((path) => classes.get(path) === null);
  if (unmapped.length > 0) return stale('test_impact', unmapped);
  const affected = await input.adapter.affected(moved);
  if (affected.outcome !== 'answered') return stale('adapter_refused');
  const { tests, groups, unknown } = affected.output;
  if (tests.length > 0 || groups.length > 0 || unknown.length > 0)
    return stale('test_impact', [
      ...new Set([...tests.map((test) => test.path), ...unknown, ...groups.map((g) => g.group)]),
    ]);
  return null;
}
