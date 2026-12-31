// A repeat must preserve the original build and every successful proof.
import assert from 'node:assert/strict';
import type { Artifact, Job } from './actions.ts';

export interface Step {
  number: number;
  name: string;
  status: string;
  conclusion: string | null;
}

const setup = 'Set up job';
const checkout = 'Run actions/checkout';
const node = 'Run actions/setup-node';
const pnpm = 'Run pnpm/action-setup';
const commit = 'Verify the checked-out commit';
const download = 'Run actions/download-artifact';
const manifest = 'Verify the release manifest';
const windows = [
  setup,
  checkout,
  node,
  commit,
  download,
  manifest,
  'Install the tarballs cleanly and start the keeper',
];
const linux = [
  setup,
  checkout,
  commit,
  pnpm,
  node,
  'Install dependencies',
  download,
  manifest,
  'Run the suite against the packed packages',
];

export function interrupted(conclusion: string | null) {
  return conclusion === 'failure' || conclusion === 'cancelled' || conclusion === 'timed_out';
}

// Only the pinned release workflows supply these steps. Require the complete
// sequence, including skipped checks. An unrecognized step is not setup.
function proofSteps(job: Job) {
  const names = job.name.startsWith('windows-install (') ? windows : linux;
  const steps = job.steps;
  assert(steps && steps.length >= names.length, 'missing release steps');
  let last = 0;
  const cleanup = new Set<string>(['Complete job']);
  for (const [i, step] of steps.entries()) {
    assert(
      step.status === 'completed' && Number.isSafeInteger(step.number) && step.number > last,
      'incomplete or unordered step',
    );
    last = step.number;
    const name = names[i];
    if (name === undefined) {
      assert(
        cleanup.delete(step.name) &&
          (step.conclusion === 'success' || step.conclusion === 'skipped'),
        'unexpected cleanup step',
      );
      continue;
    }
    const action = name.startsWith('Run ') && name.includes('/');
    const label = action ? step.name.replace(/@[a-f0-9]{40}$/, '') : step.name;
    assert(
      step.number === i + 1 && label === name && (!action || label !== step.name),
      'unexpected proof step',
    );
    if (action && name !== download) cleanup.add('Post ' + step.name);
  }
  return steps.slice(0, names.length);
}

export function failedSuite(job: Job) {
  const steps = proofSteps(job);
  assert(
    job.name.startsWith('suite (') &&
      job.status === 'completed' &&
      job.conclusion === 'failure' &&
      steps.slice(0, -1).every((s) => s.conclusion === 'success') &&
      steps.at(-1)?.conclusion === 'failure',
    'expected a single failed packed suite test after manifest verification',
  );
}

export function setupInterruption(job: Job) {
  assert(job.status === 'completed' && interrupted(job.conclusion), 'job did not stop');
  const steps = proofSteps(job);
  const at = steps.findIndex((step) => interrupted(step.conclusion));
  // In the suite the checkout's Git SHA comparison precedes tool setup.
  // It may have passed, but its failure is never a setup interruption.
  const step = steps[at];
  assert(
    step &&
      [setup, checkout, node, pnpm].includes(step.name.replace(/@[a-f0-9]{40}$/, '')) &&
      steps.slice(0, at).every((s) => s.conclusion === 'success') &&
      steps.slice(at + 1).every((s) => s.conclusion === 'skipped'),
    'not a setup-only interruption',
  );
}

// GitHub copies successful jobs into the next attempt with fresh job IDs.
// Their execution times and steps, including step times, must not change.
export function sameExecution(before: Job, after: Job) {
  assert(
    before.steps?.length &&
      before.steps.every((s) => s.status === 'completed') &&
      before.started_at &&
      Date.parse(before.started_at) <= Date.parse(before.completed_at) &&
      before.started_at === after.started_at &&
      before.completed_at === after.completed_at,
    'changed execution: ' + before.name,
  );
  if (before.name !== 'build') {
    assert(
      proofSteps(before).every((s) => s.conclusion === 'success'),
      'incomplete carried proof',
    );
  }
  assert.deepEqual(after.steps, before.steps, 'changed steps: ' + before.name);
}

export function replacement(before: Job, after: Job) {
  const steps = proofSteps(after);
  assert(
    before.id !== after.id &&
      after.started_at &&
      Date.parse(before.completed_at) <= Date.parse(after.started_at) &&
      Date.parse(after.started_at) <= Date.parse(after.completed_at) &&
      steps.every((s) => s.conclusion === 'success'),
    'missing replacement proof',
  );
  assert.deepEqual(
    steps.map((s) => s.name),
    proofSteps(before).map((s) => s.name),
    'changed proof steps',
  );
}

// The run's artifact listing alone does not say which attempt uploaded a ZIP.
// Match the original upload receipt as well as the archive digest check.
export function checkUpload(log: unknown, artifact: Artifact) {
  assert(typeof log === 'string', 'missing upload receipt');
  const digests = Array.from(
    log.matchAll(/^\S+Z SHA256 digest of uploaded artifact is ([0-9a-f]{64})\r?$/gm),
    (m) => 'sha256:' + m[1],
  );
  const ids = Array.from(
    log.matchAll(/^\S+Z Artifact release successfully finalized\. Artifact ID (\d+)\r?$/gm),
    (m) => m[1],
  );
  assert.deepEqual(digests, [artifact.digest], 'original ZIP digest differs');
  assert.deepEqual(ids, [String(artifact.id)], 'original artifact ID differs');
}
