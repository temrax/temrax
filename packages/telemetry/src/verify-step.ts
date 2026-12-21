import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import { parseVerifyRecord, type GreenRecord } from '@temrax/schema/verify';
import { parseVerifyResult, type VerifyResult } from '@temrax/schema/verify-result';
import { eventLine, gapLine, pseudonym } from './event-line.ts';
import { readTelemetryRecord } from './read.ts';
import { checkRecord, recordLimit, recordSource } from './record-source.ts';
import { recordText, sha256 } from './record.ts';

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

/** Only a green record bound to this result can request bytes from the collector.
 * The adapter itself has no store. Each returned reader checks one exact reference. */
export function greenStepPlan(
  outcome: TelemetryRecord,
  proof: TelemetryRecord,
  telemetry: TelemetryContext,
) {
  const steps: {
    digest: string;
    key: string;
    read(child: TelemetryRecord | undefined): readonly string[];
  }[] = [];
  const source = recordSource('verify-step', '1', (record, frame) => {
    const result = parseVerifyResult(recordText(outcome, recordLimit));
    const green = parseVerifyRecord(recordText(record, recordLimit), 'green-record');
    checkGreen(green, result, frame.telemetry.context.delivery);
    const { tree, contract, profile } = green.binding;
    for (const reference of green.steps) {
      steps.push({
        digest: reference.record,
        key: sha256(JSON.stringify([tree, contract, profile, reference.step])),
        read(child) {
          if (child)
            return readTelemetryRecord(stepSource(result, reference), child, frame.telemetry);
          return [
            gapLine(frame, reference.record, {
              dimension: 'source',
              reason: 'missing_source',
              records: 1,
            }),
          ];
        },
      });
    }
    return [];
  });
  const gaps = readTelemetryRecord(source, proof, telemetry);
  return { gaps, steps };
}

export function readGreenSteps(
  outcome: TelemetryRecord,
  proof: TelemetryRecord,
  steps: ReadonlyMap<string, TelemetryRecord>,
  telemetry: TelemetryContext,
) {
  const plan = greenStepPlan(outcome, proof, telemetry);
  return [...plan.gaps, ...plan.steps.flatMap((step) => step.read(steps.get(step.digest)))];
}
