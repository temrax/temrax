import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import { parseVerifyRecord, type GreenRecord } from '@temrax/schema/verify';
import { parseVerifyResult, type VerifyResult } from '@temrax/schema/verify-result';
import { eventLine, gapLine, pseudonym } from './event-line.ts';
import { readTelemetryRecord } from './read.ts';
import { checkRecord, recordLimit, recordSource } from './record-source.ts';
import { readJsonObject, recordText, sha256 } from './record.ts';

/** For locating possible witnesses only. Every binding is checked again by its exact reader. */
export function evidenceIndex(record: TelemetryRecord) {
  const { kind, run } = readJsonObject(record, recordLimit).document;
  if (kind !== 'green-record' && kind !== 'step-record') return null;
  checkRecord(typeof run === 'string');
  return { kind, run: sha256(run), digest: sha256(record.bytes) };
}

function checkGreen(green: GreenRecord, result: VerifyResult, delivery: string | undefined) {
  const { binding } = green;
  checkRecord(
    result.verdict === 'passed' &&
      result.plan.bound &&
      result.mode === green.mode &&
      result.run === sha256(green.run) &&
      result.candidate === binding.head &&
      result.base === binding.base &&
      result.tree === binding.tree &&
      binding.package === delivery &&
      result.plan.basePlan === binding.basePlan &&
      result.plan.scaffold === green.scaffold &&
      result.plan.approval === green.approval &&
      green.steps.length === result.counts.passed,
  );
}

type Reference = GreenRecord['steps'][number];

function stepSource(result: VerifyResult, reference?: Reference) {
  return recordSource('verify-step', '1', (record, frame) => {
    const step = parseVerifyRecord(recordText(record, recordLimit), 'step-record');
    checkRecord(sha256(step.run) === result.run && result.plan.bound);
    if (reference)
      checkRecord(
        step.step === reference.step &&
          frame.recordDigest === reference.record &&
          step.outcome === 'passed',
      );
    else checkRecord(result.verdict !== 'passed');
    const shared = {
      run: pseudonym('verify-run', result.run),
      candidate: result.candidate,
      step: step.step,
      record: frame.recordDigest,
      class: step.class,
      attempt: step.attempt,
    };
    return [
      eventLine(
        { ...frame, client: 'verify' },
        'verification_step',
        'step',
        step.origin === 'fresh'
          ? { ...shared, origin: 'fresh', outcome: step.outcome, original: null }
          : { ...shared, origin: 'reused', outcome: 'passed', original: step.original.record },
        step.receipt?.endedAt ?? null,
      ),
    ];
  });
}

/** A failed or stopped run can have fresh attempts but no green record. */
export function attemptSourceFor(outcome: TelemetryRecord) {
  return recordSource('verify-step', '1', (record, frame) => {
    const result = parseVerifyResult(recordText(outcome, recordLimit));
    return stepSource(result).decode(record, '1', frame.telemetry);
  });
}

/** Read the green record and only the steps it names. Each step fails independently.
 * The aggregate outcome is a separate source, even if no evidence was supplied. */
export function readGreenSteps(
  outcome: TelemetryRecord,
  proof: TelemetryRecord,
  steps: ReadonlyMap<string, TelemetryRecord>,
  telemetry: TelemetryContext,
) {
  const children: string[] = [];
  const source = recordSource('verify-step', '1', (record, frame) => {
    const result = parseVerifyResult(recordText(outcome, recordLimit));
    const green = parseVerifyRecord(recordText(record, recordLimit), 'green-record');
    checkGreen(green, result, frame.telemetry.context.delivery);
    const gaps: string[] = [];
    for (const reference of green.steps) {
      const child = steps.get(reference.record);
      if (!child)
        gaps.push(
          gapLine(frame, reference.record, {
            dimension: 'source',
            reason: 'missing_source',
            records: 1,
          }),
        );
      else
        children.push(
          ...readTelemetryRecord(stepSource(result, reference), child, frame.telemetry),
        );
    }
    return gaps;
  });
  // A child has its own observed version, including on an unsupported-version gap.
  return [...readTelemetryRecord(source, proof, telemetry), ...children];
}
