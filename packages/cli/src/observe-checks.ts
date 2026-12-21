// One collection of one repository. Never export job IDs, paths or evidence keys.
import { createHash } from 'node:crypto';
import type { RoleResult, ReviewUnit, Verdict } from '@temrax/schema/governance';
import type { VerificationStepPayload } from '@temrax/schema/observer-event';

function counter() {
  const executions = new Map<string, Set<string>>();
  const unavailable = new Set<string>();
  function add(id: string, inputs: readonly unknown[] | null) {
    if (!inputs) {
      unavailable.add(id);
      return;
    }
    const key = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
    const jobs = executions.get(key) ?? new Set<string>();
    jobs.add(id);
    executions.set(key, jobs);
  }
  function report() {
    let comparable = 0;
    for (const ids of executions.values()) comparable += ids.size;
    return {
      comparable,
      unavailable: unavailable.size,
      repeated: comparable ? comparable - executions.size : null,
    };
  }
  return { add, report };
}

// The versioned reader checks path order. Object member order is immaterial.
const units = (items: readonly ReviewUnit[]) =>
  items.map(({ path, base, candidate }) => [path, base, candidate]);

export function checkCounts() {
  const reviews = counter(),
    verification = counter();
  return {
    review(record: Verdict | RoleResult) {
      const { job, binding } = record;
      if (record.kind !== 'verdict' || record.schemaVersion !== 4) return reviews.add(job.id, null);
      const { judged, imports, rules, order, profile } = record.contentKey;
      reviews.add(job.id, [
        binding.repository,
        record.team !== null,
        record.kind,
        binding.assignment.role,
        record.readProfile,
        units(judged),
        units(imports),
        rules,
        order,
        profile,
      ]);
    },
    step(queue: boolean, key: string, step: VerificationStepPayload) {
      if (step.origin === 'fresh' && step.outcome === 'passed')
        verification.add(step.record, [queue, key]);
    },
    missingStep(identity: string) {
      verification.add(identity, null);
    },
    report() {
      const reviewJobs = reviews.report();
      const verifySteps = verification.report();
      const total = reviewJobs.comparable + verifySteps.comparable;
      return {
        checksAtSameKey: total ? (reviewJobs.repeated ?? 0) + (verifySteps.repeated ?? 0) : null,
        checkCoverage: { reviewJobs, verifySteps },
      };
    },
  };
}
