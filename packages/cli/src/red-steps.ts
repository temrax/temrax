// The failed steps of a run for its answer, and the steps that passed only on their second attempt:
// the first failed tests by name and the file with the whole report. Both come from the private
// evidence store; a report that cannot be read back leaves them out and changes no verdict. Project
// test commands have an answer of their own.
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readJUnit, type JUnitCase } from '@temrax/schema/junit';
import { parseVerifyRecord, type StepBody } from '@temrax/schema/verify';
import {
  type Attempt,
  localEvidenceStore,
  readExecutionRecord,
  type Verification,
} from '@temrax/verify';
import { shown } from './commands/answer.ts';
import { mayNeedEnvironment } from './cures.ts';

export interface VerifiedCases {
  readonly passed: number;
  readonly skipped: number;
}

const MAX_ENV_SCAN_BYTES = 256 * 1024;

/** Reads stored report or output files safely and checks whether any looks env-dependent. */
export function failuresMayNeedEnvironment(files: readonly string[]): boolean {
  for (const file of files) {
    let fd: number | null = null;
    try {
      fd = openSync(file, 'r');
      const buffer = Buffer.alloc(MAX_ENV_SCAN_BYTES);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      if (mayNeedEnvironment(buffer.subarray(0, bytesRead).toString('utf8'))) return true;
    } catch {
      // Unreadable reports never block a delivery answer.
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }
  return false;
}

/** Sums passed and skipped test cases from a stored green record for reuse messages. */
export async function greenCaseCounts(
  evidence: string,
  greenDigest: string,
): Promise<VerifiedCases | null> {
  try {
    const store = localEvidenceStore(evidence);
    const rawGreen = await store.get(greenDigest);
    if (rawGreen === null) return null;
    const green = parseVerifyRecord(
      new TextDecoder('utf-8', { fatal: true }).decode(rawGreen),
      'green-record',
    );
    let passed = 0;
    let skipped = 0;
    let counted = false;
    for (const entry of green.steps) {
      let digest: string | null = entry.record;
      for (let hop = 0; hop < 8 && digest !== null; hop += 1) {
        const rawStep = await store.get(digest);
        if (rawStep === null) break;
        const step = parseVerifyRecord(
          new TextDecoder('utf-8', { fatal: true }).decode(rawStep),
          'step-record',
        );
        if (step.origin === 'fresh') {
          if (step.receipt.cases !== null) {
            passed += step.receipt.cases.passed;
            skipped += step.receipt.cases.skipped;
            counted = true;
          }
          break;
        }
        digest = step.original.record;
      }
    }
    return counted ? { passed, skipped } : null;
  } catch {
    return null;
  }
}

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

/** What the stored report of one attempt says. */
async function redStep(
  { label, runner }: StepBody,
  attempt: Attempt | undefined,
  evidence: string,
): Promise<RedStep> {
  const none = { step: label, failed: [] };
  try {
    const store = localEvidenceStore(evidence);
    const record = await store.get(attempt?.record ?? '');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
    const digest = parseVerifyRecord(text, 'step-record').receipt?.report ?? null;
    const report = digest === null ? null : await store.get(digest);
    if (digest === null || report === null) return none;
    const failed = shown(failedCases(runner, report));
    return { step: label, failed, details: join(evidence, digest.slice(0, 2), digest) };
  } catch {
    return none;
  }
}

/** Whether a step was stopped because the run had used up its time. */
export async function timeWasUp({ execution }: Verification, evidence: string): Promise<boolean> {
  if (execution?.outcome !== 'executed') return false;
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'blocked' || entry.reason !== 'interrupted') continue;
    try {
      const record = await localEvidenceStore(evidence).get(entry.attempts.at(-1)?.execution ?? '');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
      if (readExecutionRecord(text).cancel === 'runtime_limit') return true;
    } catch {
      // Without its record nobody knows why it was stopped.
    }
  }
  return false;
}

export async function redSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
): Promise<{ readonly failures?: readonly RedStep[] }> {
  if (execution?.outcome !== 'executed') return {};
  const failures: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'failed') continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    if (step.runner === 'command') continue;
    failures.push(await redStep(step, entry.attempts.at(-1), evidence));
  }
  return failures.length > 0 ? { failures } : {};
}

/**
 * The steps that failed on their first attempt and passed on the second (REQ-VERIFY-013), with what
 * the first one says. `ofCommands` has the failed tests of the project's own test commands.
 */
export async function retriedSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
  ofCommands: ReadonlyMap<string, readonly string[]>,
): Promise<readonly RedStep[]> {
  if (execution?.outcome !== 'executed') return [];
  const retried: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'passed' || entry.attempts.length < 2) continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    retried.push(
      step.runner === 'command'
        ? { step: step.label, failed: ofCommands.get(step.label) ?? [] }
        : await redStep(step, entry.attempts[0], evidence),
    );
  }
  return retried;
}
