import {
  readEvidence,
  writeEvidence,
  type EvidenceStore,
  type StackResult,
  type InventoryFile,
  type RunnerEvidence,
} from '@temrax/core/evidence';
import { actingAccount, isListedPerson, type AccountReader } from '@temrax/core/vcs';
import type { FailureCase, KnownFailing, StepBody } from '@temrax/schema/verify';
import type { AggregateToken } from './aggregate.ts';
import { canonicalJson, checkedRecord, readCanonicalRecord, sha256 } from './canonical.ts';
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

const key = (row: FailureCase) => [row.step, row.member, row.case].join('\0');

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

export interface CaseSelection {
  readonly omit: ReadonlySet<string>;
  readonly listed: ReadonlyMap<
    string,
    {
      readonly ids: ReadonlySet<string> | null;
      readonly counts: ReadonlyMap<string, number>;
    }
  >;
  readonly prior: ReadonlyMap<string, readonly FailureCase[]>;
  readonly unmatched: readonly FailureCase[];
  readonly failures: ReadonlySet<string>;
}

function identities(step: string, files: readonly InventoryFile[]) {
  const ids = new Set<string>();
  for (const file of files) {
    if (file.detail?.length !== file.cases) return null;
    for (const row of file.detail) {
      const id = key({ step, member: file.path, case: row.id });
      if (ids.has(id)) return null;
      ids.add(id);
    }
  }
  return ids;
}

/** Match whole identities before dispatch. Unlistable steps defer matching to their report. */
export function selectCases(
  steps: readonly StepBody[],
  inventory: StackResult<'inventory'>,
  failures: readonly FailureCase[],
  aggregate: boolean,
): CaseSelection | null {
  if (inventory.outcome !== 'answered') return null;
  const approved = new Set(failures.map(key));
  const omit = new Set<string>();
  const prior = new Map<string, FailureCase[]>();
  for (const row of failures) {
    const rows = prior.get(row.step) ?? [];
    rows.push(row);
    prior.set(row.step, rows);
  }
  const listed = new Map<string, { ids: Set<string> | null; counts: Map<string, number> }>();
  const admitted = new Set<string>();
  const unmatched: FailureCase[] = [];
  const answers = new Map(inventory.output.steps.map((entry) => [entry.step, entry]));
  for (const step of steps) {
    if (step.class !== 'test') continue;
    admitted.add(step.id);
    const entry = answers.get(step.id);
    if (!entry || entry.outcome === 'failed') return null;
    if (entry.outcome !== 'listed') continue;
    const ids = identities(step.id, entry.files);
    if (!ids && !entry.files.every((file) => file.detail === null)) return null;
    const counts = new Map(entry.files.map((file) => [file.path, file.cases]));
    listed.set(step.id, { ids, counts });
    const rows = prior.get(step.id) ?? [];
    const missing = rows.filter((row) => !ids?.has(key(row)));
    unmatched.push(...missing);
    // A deleted case must not turn a subset of the approved failures into a whole-step match.
    if (
      !aggregate &&
      ids &&
      ids.size > 0 &&
      ids.size === rows.length &&
      !missing.length &&
      step.members.every((member) => counts.has(member))
    )
      omit.add(step.id);
  }
  for (const row of failures) if (!admitted.has(row.step)) unmatched.push(row);
  return { omit, listed, failures: approved, prior, unmatched };
}

/** Only the current listing constrains the report. Prior failures never define today's inventory. */
export function matchesCases(selection: CaseSelection, step: string, evidence: RunnerEvidence) {
  const ids = identities(step, evidence.files);
  if (!ids && !evidence.files.every((file) => file.detail === null)) return false;
  const listed = selection.listed.get(step);
  if (!listed) return true;
  if (
    listed.counts.size !== evidence.files.length ||
    evidence.files.some((file) => listed.counts.get(file.path) !== file.cases)
  )
    return false;
  return (
    !listed.ids ||
    !ids ||
    (listed.ids.size === ids.size && [...listed.ids].every((id) => ids.has(id)))
  );
}

/** Report only positively observed outcomes. A skip never proves recovery. */
export function observedCases(step: string, evidence: RunnerEvidence, selection: CaseSelection) {
  const ids = identities(step, evidence.files);
  const listed = selection.listed.get(step);
  const missing = listed
    ? []
    : (selection.prior.get(step) ?? [])
        .filter((row) => !ids?.has(key(row)))
        .map((row) => ({ ...row, observation: 'unmatched_case' }));
  if (!ids || listed?.ids === null) return missing;
  return missing.concat(
    evidence.files.flatMap((file) =>
      (file.detail ?? []).flatMap((row) => {
        const identity = { step, member: file.path, case: row.id };
        const known = selection.failures.has(key(identity));
        if (row.outcome === 'failed')
          return [{ ...identity, observation: known ? 'expected' : 'failed' }];
        if (row.outcome === 'passed' && known) return [{ ...identity, observation: 'recovered' }];
        return [];
      }),
    ),
  );
}

export interface FailureProposal {
  readonly base: string;
  readonly failures: readonly FailureCase[];
  readonly evidence: string;
}

/** Derive the exact set from fresh, checked results still in memory, never from a supplied list. */
export function proposeFailures(
  window: AggregateToken,
  verification: Verification,
): FailureProposal | null {
  const { admission, execution, recorded, result } = verification;
  if (
    !recorded ||
    admission?.outcome !== 'admitted' ||
    execution?.outcome !== 'executed' ||
    !execution.exactAggregate ||
    execution.detailUnavailable?.length ||
    recorded !== sha256(canonicalJson(result)) ||
    result.run !== sha256(window.run) ||
    result.candidate !== window.candidate ||
    result.base !== window.since ||
    execution.run !== window.run ||
    admission.binding.head !== window.candidate ||
    admission.binding.base !== window.since ||
    result.verdict === 'blocked' ||
    execution.locked.length ||
    execution.releases.length
  )
    return null;
  const failures: FailureCase[] = [];
  const receipts = [];
  for (const entry of execution.obligations) {
    if (entry.outcome === 'not_run') {
      if (result.verdict !== 'failed') return null;
      continue;
    }
    if (entry.outcome !== 'passed' && entry.outcome !== 'failed') return null;
    if (entry.outcome === 'passed' && entry.reused) return null;
    const record = entry.attempts.at(-1)?.record;
    if (!record) return null;
    if (entry.cases === null) {
      if (entry.outcome === 'failed') return null;
      continue;
    }
    const answer = entry.evidence;
    if (!answer?.reportDigest || !identities(entry.step, answer.files)) return null;
    receipts.push({ record, report: answer.reportDigest, files: answer.files });
    for (const file of answer.files)
      for (const row of file.detail!) {
        if (row.outcome === 'failed')
          failures.push({ step: entry.step, member: file.path, case: row.id });
      }
  }
  const hasFailures = failures.length > 0;
  if (!receipts.length || (result.verdict === 'failed') !== hasFailures) return null;
  failures.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const base = window.candidate;
  return {
    base,
    failures,
    evidence: sha256(canonicalJson({ base, recorded, receipts, failures })),
  };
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
