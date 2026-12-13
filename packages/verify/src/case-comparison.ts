// Compare checked facts only. A prior failure never defines today's inventory.
import type { InventoryFile, RunnerEvidence, StackResult } from '@temrax/core/evidence';
import type { FailureCase, StepBody } from '@temrax/schema/verify';

export const caseKey = (row: FailureCase) => [row.step, row.member, row.case].join('\0');

interface ListedCases {
  readonly ids: ReadonlySet<string> | null;
  readonly counts: ReadonlyMap<string, number>;
  readonly members: ReadonlySet<string>;
}

export interface CaseComparison {
  readonly exact: ReadonlySet<string>;
  readonly listed: ReadonlyMap<string, ListedCases>;
  readonly prior: ReadonlyMap<string, readonly FailureCase[]>;
  readonly unmatched: readonly FailureCase[];
  readonly failures: ReadonlySet<string>;
}

export function identities(step: string, files: readonly InventoryFile[]) {
  const ids = new Set<string>();
  for (const file of files) {
    if (file.detail?.length !== file.cases) return null;
    for (const row of file.detail) {
      const id = caseKey({ step, member: file.path, case: row.id });
      if (ids.has(id)) return null;
      ids.add(id);
    }
  }
  return ids;
}

/** Match whole identities before dispatch. Unlistable steps defer matching to their report. */
export function compareCases(
  steps: readonly StepBody[],
  inventory: StackResult<'inventory'>,
  failures: readonly FailureCase[],
): CaseComparison | null {
  if (inventory.outcome !== 'answered') return null;
  const approved = new Set(failures.map(caseKey));
  const exact = new Set<string>();
  const prior = new Map<string, FailureCase[]>();
  for (const row of failures) {
    const rows = prior.get(row.step) ?? [];
    rows.push(row);
    prior.set(row.step, rows);
  }
  const listed = new Map<string, ListedCases>();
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
    listed.set(step.id, { ids, counts, members: new Set(step.members) });
    const rows = prior.get(step.id) ?? [];
    const missing = rows.filter((row) => !ids?.has(caseKey(row)));
    unmatched.push(...missing);
    // A deleted case must not turn a subset of the approved failures into a whole-step match.
    if (
      ids &&
      ids.size > 0 &&
      ids.size === rows.length &&
      !missing.length &&
      step.members.every((member) => counts.has(member))
    )
      exact.add(step.id);
  }
  for (const row of failures) if (!admitted.has(row.step)) unmatched.push(row);
  return { exact, listed, failures: approved, prior, unmatched };
}

/** An explicit loss of detail can still have a valid report. A missing report cannot. */
export function caseReportRefusal(
  comparison: CaseComparison | undefined,
  step: StepBody,
  digest: string | null,
  evidence: RunnerEvidence | null,
): 'unmatched_case' | null {
  if (!comparison || step.class !== 'test') return null;
  return evidence && evidence.reportDigest === digest && matchesCases(comparison, step.id, evidence)
    ? null
    : 'unmatched_case';
}

/** Only the current listing constrains the report. Prior failures never define today's inventory. */
export function matchesCases(selection: CaseComparison, step: string, evidence: RunnerEvidence) {
  const ids = identities(step, evidence.files);
  if (!ids && !evidence.files.every((file) => file.detail === null)) return false;
  const listed = selection.listed.get(step);
  if (!listed) return evidence.files.every((file) => file.unlistedNonPassing === undefined);
  // Subtract only the non-passing surplus checked by the runner and protocol.
  // Every listed member still has to be present with its entire listed count.
  const remaining = new Map(listed.counts);
  for (const file of evidence.files) {
    const count = remaining.get(file.path);
    const extra = file.unlistedNonPassing;
    if (count === undefined && (extra === undefined || !listed.members.has(file.path)))
      return false;
    if (file.cases - (extra ?? 0) !== (count ?? 0)) return false;
    remaining.delete(file.path);
  }
  if (remaining.size > 0) return false;
  return (
    !listed.ids ||
    !ids ||
    (listed.ids.size === ids.size && [...listed.ids].every((id) => ids.has(id)))
  );
}
