import {
  readEvidence,
  writeEvidence,
  type EvidenceStore,
  type StackResult,
} from '@temrax/core/evidence';
import { actingAccount, isListedPerson, type AccountReader } from '@temrax/core/vcs';
import type { BasePlan, ContractHead, KnownFailing, PlanApproval } from '@temrax/schema/verify';
import type { AggregateToken } from './aggregate.ts';
import { canonicalJson, checkedRecord, readCanonicalRecord } from './canonical.ts';
import { mergeGovernanceSettings } from '@temrax/core/config';
import { baseConfiguration } from './provenance.ts';
import type { GitRepository } from './git.ts';
import type { Admission } from './admission.ts';
import { compareCases, type CaseComparison } from './case-comparison.ts';
import { omittedSteps } from './case-omission.ts';
import { proposeFailures } from './failure-proposal.ts';
import type { Verification } from './verification.ts';

/** Only the trusted entry layer selects the store, separate from reports and plan approvals. */
export interface FailureCheck {
  readonly store: EvidenceStore;
  readonly digest: string | null;
  readonly aggregate: boolean;
  readonly inventory: StackResult<'inventory'>;
}

export type ListRefusal =
  'known_failing_invalid' | 'known_failing_base' | 'approver_unlisted' | 'unmatched_case';

export async function readKnownFailures(
  store: EvidenceStore,
  digest: string,
  base: string,
  approvers: readonly string[],
): Promise<KnownFailing | ListRefusal> {
  try {
    const bytes = await readEvidence(store, digest);
    if (!bytes) return 'known_failing_invalid';
    const record = readCanonicalRecord(
      new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes),
      'known-failing',
    );
    if (record.base !== base) return 'known_failing_base';
    if (!isListedPerson(record.approver.account, approvers)) return 'approver_unlisted';
    return record;
  } catch {
    return 'known_failing_invalid';
  }
}

export interface CasePlan {
  readonly comparison: CaseComparison;
  readonly omit: ReadonlySet<string>;
  readonly aggregate: boolean;
}

/** Resolve the trusted list only after the plan records have been bound to admission. */
export async function prepareFailureCheck(
  check: FailureCheck,
  checkout: GitRepository,
  admission: Extract<Admission, { outcome: 'admitted' }>,
  records: { readonly basePlan: BasePlan; readonly contract: ContractHead },
  approval: PlanApproval,
): Promise<CasePlan | ListRefusal> {
  const { store, digest, inventory, aggregate } = check;
  if (!aggregate && digest === null) return 'known_failing_invalid';
  const base = admission.binding.base;
  const list =
    digest === null
      ? null
      : await readKnownFailures(
          store,
          digest,
          base,
          mergeGovernanceSettings((await baseConfiguration(checkout, base)).config).approvers,
        );
  if (typeof list === 'string') return list;
  const comparison = compareCases(admission.steps, inventory, list?.failures ?? []);
  if (!comparison) return 'unmatched_case';
  const omit = omittedSteps(
    comparison.exact,
    aggregate,
    records.basePlan,
    records.contract,
    approval,
  );
  return { comparison, omit, aggregate };
}

export async function approveFailures(input: {
  readonly window: AggregateToken;
  readonly verification: Verification;
  readonly store: EvidenceStore;
  readonly account: AccountReader;
  readonly approvers: readonly string[];
  readonly consent: (text: string) => Promise<boolean>;
}) {
  const proposal = proposeFailures(input.window, input.verification);
  if (!proposal) return { reason: 'inexact_evidence' } as const;
  const account = await actingAccount(input.account);
  if (!account || !isListedPerson(account, input.approvers))
    return { reason: 'approver_unlisted' } as const;
  const record = checkedRecord(
    { kind: 'known-failing', schemaVersion: 1, approver: { account }, ...proposal },
    'known-failing',
  );
  const text = canonicalJson(record);
  if (!(await input.consent(text))) return { reason: 'not_approved', proposal } as const;
  const digest = await writeEvidence(input.store, Buffer.from(text));
  return { digest, proposal } as const;
}
