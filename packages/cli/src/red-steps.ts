// The failed steps of a run for its answer: the first failed tests by name and the file with the
// whole report. Both come from the private evidence store; a report that cannot be read back leaves
// them out and changes no verdict. Project test commands have an answer of their own.
import { join } from 'node:path';
import { readJUnit, type JUnitCase } from '@temrax/schema/junit';
import { parseVerifyRecord, type StepBody } from '@temrax/schema/verify';
import { localEvidenceStore, type Verification } from '@temrax/verify';
import { shown } from './commands/answer.ts';

export interface RedStep {
  readonly step: string;
  readonly failed: readonly string[];
  /** The stored report with the messages of the failed tests. */
  readonly details?: string;
}

/** Node names a case by its enclosing suites; the other runners name its file in `classname`. */
const nameOf = (runner: string | null, { suites, classname, name }: JUnitCase) =>
  runner === 'node' ? [...suites, name].join(' > ') : classname ? `${classname} ${name}` : name;

export function failedCases(runner: string | null, report: Uint8Array): readonly string[] {
  try {
    return readJUnit(report)
      .cases.filter(({ outcome }) => outcome === 'failed' || outcome === 'errored')
      .map((entry) => nameOf(runner, entry));
  } catch {
    // Playwright writes JSON; its file is named all the same.
    return [];
  }
}

export async function redSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
): Promise<{ readonly failures?: readonly RedStep[] }> {
  if (execution?.outcome !== 'executed') return {};
  const store = localEvidenceStore(evidence);
  const failures: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'failed') continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    if (step.runner === 'command') continue;
    const none = { step: step.label, failed: [] };
    try {
      const record = await store.get(entry.attempts.at(-1)?.record ?? '');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
      const digest = parseVerifyRecord(text, 'step-record').receipt?.report ?? null;
      const report = digest === null ? null : await store.get(digest);
      failures.push(
        digest === null || report === null
          ? none
          : {
              step: step.label,
              failed: shown(failedCases(step.runner, report)),
              details: join(evidence, digest.slice(0, 2), digest),
            },
      );
    } catch {
      failures.push(none);
    }
  }
  return failures.length > 0 ? { failures } : {};
}
