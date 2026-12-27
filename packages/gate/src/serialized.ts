// REQ-VERIFY-020: recheck the confirmation under the current target lock.
// The green run and the architect can have different bases and different profiles.
import type { StackAdapter } from '@temrax/core/evidence';
import type { ContractHead, GreenRecord } from '@temrax/schema/verify';
import {
  baseChangeImpact,
  changedPaths,
  chooseConfirmation,
  expectedCommandPlan,
  readCommandChange,
  isAncestor,
  isConfirmation,
  planBinding,
  planChange,
  planServerRun,
  PublishedStoreRefusal,
  readPublishedApprovals,
  treePaths,
  type ApprovalStore,
  type BaseConfiguration,
  type Confirmed,
  type StoredConfirmation,
} from '@temrax/verify';
import type { GateSubject } from './compose.ts';

interface LockedVerification {
  readonly store: ApprovalStore;
  readonly configuration: BaseConfiguration;
  readonly subject: GateSubject;
  readonly initialBase: string;
  readonly contract: ContractHead;
  readonly green: GreenRecord;
  readonly adapter: StackAdapter;
}

const stale = (condition: string) => ({ refusal: 'confirmation_stale', condition });

/** A refusal stops this judgement. Never try a second record after the chosen one fails. */
export async function serializedConfirmation(input: LockedVerification) {
  const { store, configuration, subject, green } = input;
  const { base, head } = subject;
  let published;
  try {
    published = await readPublishedApprovals(store);
  } catch (error) {
    if (error instanceof PublishedStoreRefusal) return { refusal: error.reason };
    throw error;
  }
  const records = new Map(published.records.map((entry) => [entry.digest, entry]));
  const confirmations: StoredConfirmation[] = [];
  const ancestors = new Set<string>();
  let hasSubject = false;
  for (const entry of published.records) {
    if (entry.kind !== 'plan-approval') continue;
    const approval = entry.record;
    if (approval.schemaVersion === 1 || !approval.subject) continue;
    if (approval.subject.head !== head) {
      if (entry.digest === green.approval) return stale('head_changed');
      continue;
    }
    hasSubject = true;
    if (
      approval.binding.contract !== green.binding.contract ||
      !isConfirmation(approval, configuration.config)
    )
      continue;
    confirmations.push({ digest: entry.digest, approval });
    const older = approval.subject.base;
    if (older !== base && !ancestors.has(older) && (await isAncestor(store, older, base)))
      ancestors.add(older);
  }
  const chosen = chooseConfirmation(
    confirmations,
    { base, head, contract: green.binding.contract },
    (older) => ancestors.has(older),
  );
  if (chosen === null) {
    // An ordinary team approval still suffices for its original, unmoved tree.
    if (!hasSubject && base === input.initialBase && base === green.binding.base) return null;
    return { refusal: 'confirmation_missing' };
  }
  const { approval } = chosen;
  const scaffold = records.get(approval.scaffold);
  const original = records.get(approval.binding.basePlan);
  if (scaffold?.kind !== 'plan-scaffold' || original?.kind !== 'base-plan')
    return { refusal: 'confirmation_unbound' };
  return checkSelection(input, { approval, scaffold: scaffold.record, basePlan: original.record });
}

async function checkSelection(input: LockedVerification, confirmed: Confirmed) {
  const { store, configuration, subject, green, adapter, contract } = input;
  const { base, head, merge } = subject;
  const { approval } = confirmed;
  const { tree, profile } = green.binding;
  if (approval.subject.base === base && approval.subject.tree !== tree)
    return stale('tree_mismatch');
  const { changed, recovered } = await readCommandChange(
    store,
    base,
    merge,
    configuration.settings.stack,
    changedPaths,
  );
  const planned = await planChange({
    adapter,
    base,
    tree,
    profile,
    contract,
    treePaths: await treePaths(store, merge),
    changed,
    configuration: {
      digest: configuration.digest,
      unknownPolicy: configuration.settings.verify.unknown,
    },
    graphs: { sources: [], cache: null },
  });
  if (planned.outcome !== 'planned') return stale(planned.reason);
  // A later working diff must not narrow an explicitly confirmed full run.
  const full = confirmed.basePlan.adapter.name === 'command-full';
  if (recovered && !full) return stale('selection_unknown');
  const basePlan =
    full &&
    configuration.settings.stack.adapter === 'command' &&
    planned.basePlan.adapter.name === 'command' &&
    planned.basePlan.adapter.version === 1 &&
    planned.basePlan.selection === 'complete'
      ? expectedCommandPlan(base, configuration, changed, true)
      : planned.basePlan;
  if (basePlan.selection === 'unknown' && basePlan.unknownPolicy === 'block')
    return stale('selection_unknown');
  const binding = planBinding({ head: merge, tree, base, contract, profile, basePlan });
  const decision = planServerRun(confirmed, { binding, basePlan, head });
  if (decision.outcome === 'configuration_changed') return { refusal: decision.outcome };
  if (decision.outcome === 'confirmation_stale') return stale(decision.reason);

  // Recheck already cleared the diff from the green run. A fresh green run may cover
  // a newer base than the confirmation, so also check the architect's full base diff.
  if (decision.path === 'transfer' && approval.subject.base !== green.binding.base) {
    const moved = await changedPaths(store, approval.subject.base, base);
    const impact = await baseChangeImpact(
      { repository: store, base, adapter },
      moved,
      confirmed.basePlan.configuration,
    );
    if (impact) return stale(impact.reason);
  }
  const steps = green.steps.map(({ step }) => step).sort();
  if (
    steps.length !== decision.obligations.length ||
    steps.some((step, index) => step !== decision.obligations[index])
  )
    return { refusal: 'uncovered_step' };
  return null;
}
