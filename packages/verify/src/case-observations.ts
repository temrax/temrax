import type { RunnerEvidence } from '@temrax/core/evidence';
import { caseKey, identities, type CaseComparison } from './case-comparison.ts';

/** Report only positively observed outcomes. A skip never proves recovery. */
export function observedCases(step: string, evidence: RunnerEvidence, selection: CaseComparison) {
  const ids = identities(step, evidence.files);
  const listed = selection.listed.get(step);
  const missing = listed
    ? []
    : (selection.prior.get(step) ?? [])
        .filter((row) => !ids?.has(caseKey(row)))
        .map((row) => ({ ...row, observation: 'unmatched_case' }));
  if (!ids || listed?.ids === null) return missing;
  return missing.concat(
    evidence.files.flatMap((file) =>
      (file.detail ?? []).flatMap((row) => {
        const identity = { step, member: file.path, case: row.id };
        const known = selection.failures.has(caseKey(identity));
        if (row.outcome === 'failed')
          return [{ ...identity, observation: known ? 'expected' : 'failed' }];
        if (row.outcome === 'passed' && known) return [{ ...identity, observation: 'recovered' }];
        return [];
      }),
    ),
  );
}

/** Omitted and unexecuted steps supply no observed outcomes. */
export function caseDiagnostics(
  selection: CaseComparison,
  results: readonly { readonly step: string; readonly evidence?: RunnerEvidence | null }[],
) {
  return {
    detailUnavailable: results.flatMap((entry) =>
      selection.listed.get(entry.step)?.ids === null ||
      entry.evidence?.files.some((file) => file.detail === null)
        ? [entry.step]
        : [],
    ),
    observations: selection.unmatched
      .map((row) => ({ ...row, observation: 'unmatched_case' }))
      .concat(
        results.flatMap((entry) =>
          entry.evidence ? observedCases(entry.step, entry.evidence, selection) : [],
        ),
      ),
  };
}
