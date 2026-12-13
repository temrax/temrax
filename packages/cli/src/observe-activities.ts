// Project validated store records to instants. None of the store's text is telemetry.
import { evidenceSettings } from '@temrax/core/evidence';
import { mergeGovernanceSettings, type EffectiveConfig } from '@temrax/core/config';
import { activityGap, deliveryActivity, recordAdditions } from '@temrax/observer';
import type { ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import {
  isConfirmation,
  PublishedStoreRefusal,
  readPublishedApprovals,
  readPublishedContracts,
  readPublishedGovernanceStore,
  resolveChain,
  type GitRepository,
} from '@temrax/verify';
import type { BoundActivity } from './observe-records.ts';

export async function collectActivities(
  config: EffectiveConfig,
  repository: string,
  executable: () => string,
  clock: { readonly observedAt: string; readonly stream: ObservationStream },
  bound: readonly BoundActivity[],
  account?: string,
) {
  const events: ObserverEvent[] = [];
  const { contractRef, approvalRef } = evidenceSettings(config).git;
  if (!contractRef) return events;
  const packages = new Map<string, string>();
  const gap = (identity: string, error: unknown) => {
    const reason =
      error instanceof PublishedStoreRefusal
        ? error.refusal === 'unsupported_version'
          ? 'unknown_format_version'
          : 'invalid_record'
        : 'missing_source';
    events.push(activityGap(clock, identity, reason));
  };
  let git: GitRepository;
  try {
    git = { repository, git: executable() };
  } catch (error) {
    gap('store', error);
    return events;
  }
  async function times(tip: string | null) {
    if (!tip) return new Map<string, string>();
    try {
      return await recordAdditions(repository, git.git, tip);
    } catch {
      return new Map<string, string>();
    }
  }
  try {
    const { revisions, tip } = await readPublishedContracts({ ...git, ref: contractRef });
    const added = await times(tip);
    for (const delivery of new Set(revisions.map((item) => item.head.package))) {
      const chain = resolveChain(revisions, delivery, mergeGovernanceSettings(config).approvers);
      if (chain.outcome !== 'authorized') {
        events.push(activityGap(clock, 'chain:' + delivery, 'invalid_record'));
        continue;
      }
      for (const { digest, head } of chain.revisions) {
        packages.set(digest, delivery);
        if (account === undefined && head.authorizer.role === 'architect')
          events.push(deliveryActivity(clock, 'contract', digest, delivery, added.get(digest)));
      }
    }
  } catch (error) {
    gap('contracts', error);
  }
  try {
    const { records } = await readPublishedApprovals({ ...git, ref: approvalRef });
    for (const entry of records) {
      if (entry.kind !== 'plan-approval') continue;
      const approval = entry.record;
      if (!isConfirmation(approval, config)) continue;
      if (
        account !== undefined &&
        (approval.schemaVersion !== 3 ||
          approval.approver.account.toLowerCase() !== account.toLowerCase())
      )
        continue;
      const { binding, subject } = approval;
      const matches =
        packages.get(binding.contract) === binding.package &&
        subject.base === binding.base &&
        subject.tree === binding.tree;
      events.push(
        deliveryActivity(
          clock,
          'confirmation',
          entry.digest,
          matches ? binding.package : undefined,
          approval.approvedAt,
        ),
      );
    }
  } catch (error) {
    gap('approvals', error);
  }

  for (const kind of ['verdict', 'gate-decision'] as const) {
    const matches = bound.filter(
      (item) => item.action === (kind === 'verdict' ? 'review' : 'submit'),
    );
    if (!matches.length) continue;
    try {
      const { records, tip } = await readPublishedGovernanceStore(git, kind);
      const added = await times(tip);
      const valid = new Set(records.map((item) => item.digest));
      for (const { action, digest, delivery, contract } of matches) {
        const linked =
          valid.has(digest) &&
          (action === 'review' || (contract && packages.get(contract) === delivery));
        events.push(
          deliveryActivity(clock, action, digest, linked ? delivery : undefined, added.get(digest)),
        );
      }
    } catch (error) {
      gap(kind, error);
    }
  }
  return events;
}
