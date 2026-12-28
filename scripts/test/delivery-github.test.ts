// What the read-only view makes of GitHub's answers. No test reaches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { auditEvidence } from '../delivery-controller/github.ts';
import { run } from '../delivery-controller/main.ts';
import { handoffOf, padded, pilotPull } from '../delivery-controller/pilot.ts';
import {
  auditRun,
  jobsAnswer,
  recordedReader,
  REPOSITORY,
  runsAnswer,
  type Job,
  type RecordedWorld,
} from './support/delivery-github-answers.ts';

const TIP = padded('97ce7fea');
const GATE_GREEN = jobsAnswer({ name: 'queue-gate', conclusion: 'success' });

/** Hands over #714 and #713 and reads once; 714 has landed, 713 is open. */
function watchOnce(t: TestContext, changed: Partial<RecordedWorld> = {}): string[] {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-delivery-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [landed, open] = [pilotPull(714), pilotPull(713)];
  const world: RecordedWorld = {
    tip: TIP,
    pulls: new Map([
      [714, { head: landed.head, landed: TIP }],
      [713, { head: open.head, landed: null }],
    ]),
    gateJobs: GATE_GREEN,
    ...changed,
  };
  const state = ['--state', join(folder, 'state')];
  const file = join(folder, 'handoff.json');
  const lines: string[] = [];
  for (const pull of [landed, open]) {
    writeFileSync(file, JSON.stringify(handoffOf(pull, pull.owner)));
    assert.equal(
      run(['handoff', ...state, '--file', file], () => undefined),
      0,
    );
  }
  const code = run(
    ['watch-once', ...state, '--repository', REPOSITORY],
    (line) => lines.push(line),
    () => recordedReader(world),
  );
  assert.equal(code, 0, lines.join('\n'));
  return lines;
}

test('the live view counts an audited landing and names what it cannot see', (t) => {
  assert.deepEqual(watchOnce(t), [
    'target 1:refs/heads/main; simulation: nothing was submitted',
    '  wait #713 [handed_over]: review_not_observed (reviewer), preliminary_not_observed (machine check)',
    '  counted #714 at 97ce7fea',
  ]);
});

test('a green workflow with a skipped queue-gate job is not ready', (t) => {
  const gateJobs = jobsAnswer(
    { name: 'plan', conclusion: 'success' },
    { name: 'queue-gate', conclusion: 'skipped' },
  );
  assert.match(watchOnce(t, { gateJobs })[1]!, /queue_gate_skipped \(package owner worker-3\)/u);
});

test('an entry of the live queue that no intent explains stops the target', (t) => {
  assert.match(
    watchOnce(t, { groups: [[900, padded('beef0001')]] })[1]!,
    /^ {2}hold: foreign_queue_entry #900 \(repository owner\), queue_busy/u,
  );
});

const AUDIT: Job = { name: 'main-audit', conclusion: 'success' };
const AUDITS: readonly [name: string, result: string, run: object | null, ...jobs: Job[]][] = [
  ['its job succeeded', 'green', {}, AUDIT],
  [
    'its job failed in the latest attempt',
    'red',
    {},
    { ...AUDIT, conclusion: 'failure', attempt: 2 },
  ],
  ['its job was skipped', 'skipped', {}, { ...AUDIT, conclusion: 'skipped' }],
  ['its job still runs', 'pending', {}, { ...AUDIT, status: 'in_progress', conclusion: null }],
  ['the run has no such job', 'missing', {}, { ...AUDIT, name: 'other' }],
  ['the job is there twice', 'unreadable', {}, AUDIT, AUDIT],
  ['there is no run', 'missing', null],
  ['the run is for another commit', 'missing', { head_sha: padded('c0ffee01') }, AUDIT],
  ['the run was not started by a push', 'missing', { event: 'workflow_dispatch' }, AUDIT],
  ['the run is of another workflow', 'missing', { path: '.github/workflows/ci.yml' }, AUDIT],
];

for (const [name, result, changed, ...jobs] of AUDITS)
  test(`the main audit is ${result} when ${name}`, () => {
    const runs = changed ? runsAnswer(auditRun(TIP, { ...changed })) : runsAnswer();
    assert.equal(auditEvidence(TIP, runs, () => jobsAnswer(...jobs)).result, result);
  });

test('the newest audit run decides, whatever an older one says', () => {
  const runs = runsAnswer(auditRun(TIP, { id: 301 }), auditRun(TIP));
  const { result, run: decided } = auditEvidence(TIP, runs, (id) =>
    jobsAnswer({ ...AUDIT, conclusion: id === 301 ? 'failure' : 'success' }),
  );
  assert.deepEqual([result, decided], ['red', 301]);
});
