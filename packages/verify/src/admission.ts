// The one way a verification plan starts (REQ-VERIFY-004, claims 2 and 11): the checkers are
// checked to come from outside the candidate, the plan is bound again to the candidate as it is now,
// its configuration must be the base's, and the stored approval is checked against it. A stale or
// unbound plan, an invalid approval, a checker or configuration not from outside the candidate or an
// unknown selection under the `block` policy starts nothing.
import { operationSettings } from '@temrax/core/config';
import type {
  BasePlan,
  CaseInventory,
  ContractHead,
  PlanBinding,
  StepBody,
} from '@temrax/schema/verify';
import { checkApproval, type ApprovalVerdict } from './approval.ts';
import { readApproval, type ApprovalStore } from './approval-store.ts';
import { planBinding } from './binding.ts';
import { recordDigest } from './canonical.ts';
import { commandPlanMatches, readCommandChange, requiresAllCommands } from './command-selection.ts';
import {
  compareCheckout,
  hasLine,
  isAncestor,
  commitsAt,
  untrustedConfigurationKeys,
  type GitRepository,
} from './git.ts';
import { mixedChangeGuard, type GuardVerdict, type PathClass } from './guard.ts';
import { planScaffold } from './plan.ts';
import {
  baseConfiguration,
  checkProvenance,
  verifierLocation,
  type CheckerSource,
} from './provenance.ts';
import { VerifyRefusal } from './refusal.ts';

export interface AdmissionInput {
  /** The candidate's working tree and the Git executable that reads it. */
  readonly candidate: GitRepository;
  /** The approval store of the same repository. */
  readonly store: ApprovalStore;
  /** The digest of the approval the caller names, or `null` without one. */
  readonly approval: string | null;
  /** The queue job binds every step to its reconstructed scaffold. No CLI flag sets this. */
  readonly fullSelection?: true;
  /** The expected base commit. */
  readonly base: string;
  readonly contract: ContractHead;
  readonly profile: string;
  /** The base plan computed for this candidate and base. */
  readonly basePlan: BasePlan;
  /** The case inventory counted for this base plan. */
  readonly inventory: CaseInventory;
  /** The trusted stack adapter's layout of exactly the base plan's changed paths. */
  readonly layout: readonly PathClass[];
  /** Enforcing path prefixes supplied by the trusted caller, as for the queue gate. */
  readonly enforcing: readonly string[];
  /** The stack adapter and runner plugins that will take part, beside the verifier and Git. */
  readonly checkers?: readonly CheckerSource[];
}

type Refused<R> = { readonly outcome: 'refused'; readonly reason: R };
/** Each refusal of the approval rules, with its own fields. */
type ApprovalRefusal<V> = V extends { valid: false }
  ? { readonly outcome: 'refused' } & Omit<V, 'valid'>
  : never;
export type Admission =
  | {
      readonly outcome: 'admitted';
      readonly binding: PlanBinding;
      readonly scaffold: string;
      readonly approval: string;
      /** The obligations of the groups the approval runs, sorted by identity. */
      readonly steps: readonly StepBody[];
    }
  | Refused<
      | 'candidate_source'
      | 'unresolvable_source'
      | 'dirty_tree_line_endings'
      | 'base_not_ancestor'
      | 'untrusted_configuration'
      | 'selection_unknown'
      | 'uncovered_step'
      | 'unbound_plan'
    >
  | {
      readonly outcome: 'refused';
      readonly reason: 'unsupported_submodule' | 'dirty_tree';
      readonly busyFile?: string;
    }
  | {
      readonly outcome: 'refused';
      readonly reason: 'unsafe_git_configuration';
      readonly keys: readonly string[];
    }
  | Exclude<GuardVerdict, { outcome: 'passed' }>
  | ApprovalRefusal<ApprovalVerdict>;

/** Checks the checkers before Git runs at all: the Git executable is one of them. */
function provenanceRefusal(input: AdmissionInput): Admission | null {
  try {
    checkProvenance(input.candidate.repository, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: input.candidate.git },
      { role: 'git', location: input.store.git },
      ...(input.checkers ?? []),
    ]);
    return null;
  } catch (error) {
    if (
      error instanceof VerifyRefusal &&
      (error.code === 'candidate_source' || error.code === 'unresolvable_source')
    )
      return { outcome: 'refused', reason: error.code };
    throw error;
  }
}

export async function admitPlan(input: AdmissionInput): Promise<Admission> {
  const { candidate, basePlan } = input;
  const untrusted = provenanceRefusal(input);
  if (untrusted !== null) return untrusted;
  // The repository's own configuration is read before any other Git call can act on it.
  const keys = await untrustedConfigurationKeys(candidate);
  if (keys.length > 0) return { outcome: 'refused', reason: 'unsafe_git_configuration', keys };
  const { base } = input;
  const [checkedOut, known] = await commitsAt(candidate, ['HEAD', base]);
  if (!checkedOut || known?.commit !== base) return { outcome: 'refused', reason: 'unbound_plan' };
  const { commit: head, tree } = checkedOut;
  const { issue, difference, busyFile } = await compareCheckout(candidate, head, base);
  if (issue) return { outcome: 'refused', reason: 'unsupported_submodule', ...issue };
  if (difference !== null)
    return { outcome: 'refused', reason: difference, ...(busyFile ? { busyFile } : {}) };
  if (!(await isAncestor(candidate, base, head)))
    return { outcome: 'refused', reason: 'base_not_ancestor' };
  // The plan and the approval ref must come from the base's configuration, not the candidate's.
  const configuration = await baseConfiguration(candidate, base);
  if (
    basePlan.configuration !== configuration.digest ||
    basePlan.unknownPolicy !== configuration.settings.verify.unknown ||
    input.store.ref !== configuration.settings.git.approvalRef
  )
    return { outcome: 'refused', reason: 'untrusted_configuration' };
  // The plan must describe exactly this change, as Git reports it.
  const { changed, recovered } = await readCommandChange(
    candidate,
    base,
    head,
    configuration.settings.stack,
  );
  if (
    changed.length !== basePlan.changed.length ||
    changed.some((path, index) => path !== basePlan.changed[index])
  )
    return { outcome: 'refused', reason: 'stale_plan', fields: ['changed'] };
  if (
    (recovered || basePlan.adapter.name === 'command-full') &&
    !commandPlanMatches(basePlan, configuration, changed, recovered)
  )
    return { outcome: 'refused', reason: 'uncovered_step' };
  // A change mixing product code with rules starts nothing (REQ-VERIFY-017).
  const guard = mixedChangeGuard(changed, input.layout, configuration.config, input.enforcing);
  if (guard.outcome !== 'passed') return guard;
  // An unmapped change under `block` stops before any approval is read (REQ-VERIFY-003).
  if (basePlan.selection === 'unknown' && basePlan.unknownPolicy === 'block')
    return { outcome: 'refused', reason: 'selection_unknown' };
  const binding = planBinding({
    head,
    tree,
    base,
    contract: input.contract,
    profile: input.profile,
    basePlan,
  });
  const scaffold = planScaffold({ binding, basePlan, inventory: input.inventory });
  if (input.fullSelection) {
    if (operationSettings(configuration.config).mode !== 'single-user')
      return { outcome: 'refused', reason: 'unsupported_mode' };
    const digest = recordDigest(scaffold);
    if (input.approval !== digest) return { outcome: 'refused', reason: 'unbound_plan' };
    return {
      outcome: 'admitted',
      binding,
      scaffold: digest,
      approval: digest,
      steps: basePlan.steps,
    };
  }
  const approval = input.approval === null ? null : await readApproval(input.store, input.approval);
  if (approval === null) return { outcome: 'refused', reason: 'unbound_plan' };
  const verdict = await checkApproval(approval, {
    config: configuration.config,
    binding,
    scaffold,
    basePlan,
    contract: input.contract,
    evidenceLine: (path, line) => hasLine(candidate, head, path, line),
  });
  if (!verdict.valid) {
    const { valid: _valid, ...refusal } = verdict;
    return { outcome: 'refused', ...refusal };
  }
  const run = new Set(verdict.run);
  const selected = new Set(
    basePlan.groups.filter((group) => run.has(group.group)).flatMap((group) => group.steps),
  );
  // The green record must cover every step selected by the base's path rules.
  const stack = configuration.settings.stack;
  if (requiresAllCommands(stack) && basePlan.steps.some((step) => !selected.has(step.id)))
    return { outcome: 'refused', reason: 'uncovered_step' };
  return {
    outcome: 'admitted',
    binding,
    scaffold: recordDigest(scaffold),
    approval: input.approval!,
    steps: basePlan.steps.filter((step) => selected.has(step.id)),
  };
}
