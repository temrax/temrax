// What the read-only view makes of GitHub's answers. No test reaches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { auditEvidence, auditRuns } from '../delivery-controller/github.ts';
import { run } from '../delivery-controller/main.ts';
import { handoffOf, padded, pilotPull } from '../delivery-controller/pilot.ts';
import {
  AUDIT,
  auditRun,
  jobsAnswer,
  recordedReader,
  REPOSITORY,
  runsAnswer,
  type Job,
  type RecordedWorld,
} from './support/delivery-github-answers.ts';

const TIP = padded('97ce7fea');
const HEAD = pilotPull(713).head;
const GATE: Job = { name: 'queue-gate', conclusion: 'success' };

/** Hands over #714 and #713 and reads each world once; 714 has landed, 713 is open. */
function watchOnce(t: TestContext, ...worlds: Partial<RecordedWorld>[]): string[] {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-delivery-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [landed, open] = [pilotPull(714), pilotPull(713)];
  const good: RecordedWorld = {
    tip: TIP,
    pulls: new Map([
      [714, { head: landed.head, landed: TIP }],
      [713, { head: open.head, landed: null }],
    ]),
    gateJobs: jobsAnswer(HEAD, GATE),
  };
  const state = ['--state', join(folder, 'state')];
  const file = join(folder, 'handoff.json');
  let lines: string[] = [];
  for (const pull of [landed, open]) {
    writeFileSync(file, JSON.stringify(handoffOf(pull, pull.owner)));
    assert.equal(
      run(['handoff', ...state, '--file', file], () => undefined),
      0,
    );
  }
  for (const changed of worlds.length ? worlds : [{}]) {
    lines = [];
    const code = run(
      ['watch-once', ...state, '--repository', REPOSITORY],
      (line) => lines.push(line),
      () => recordedReader({ ...good, ...changed }),
    );
    assert.equal(code, 0, lines.join('\n'));
  }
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
  const plan = { name: 'plan', conclusion: 'success' };
  const gateJobs = jobsAnswer(HEAD, plan, { ...GATE, conclusion: 'skipped' });
  assert.match(watchOnce(t, { gateJobs })[1]!, /queue_gate_skipped \(package owner worker-3\)/u);
});

test('a green job does not outweigh its run: neither a failed one nor a later attempt', (t) => {
  const failed = { gateRun: { conclusion: 'failure' } };
  assert.match(watchOnce(t, failed)[1]!, /queue_gate_red \(package owner worker-3\)/u);
  const second = {
    gateRun: { run_attempt: 2 },
    gateJobs: jobsAnswer(HEAD, { ...GATE, attempt: 2 }),
  };
  const third = {
    gateRun: { run_attempt: 3, status: 'queued', conclusion: null },
    gateJobs: jobsAnswer(HEAD),
  };
  assert.doesNotMatch(watchOnce(t, second)[1]!, /queue_gate/u);
  assert.match(watchOnce(t, second, third)[1]!, /queue_gate_pending \(machine check\)/u);
});

test('a counted delivery is judged anew when its audit runs again, and not read again before', (t) => {
  const tip = padded('c0ffee01');
  const later = [auditRun(tip, { id: 301 }), AUDIT] as const;
  const again = auditRun(TIP, { run_attempt: 2, conclusion: 'failure' });
  const failed = { ...AUDIT, attempt: 2, conclusion: 'failure' };
  const last = (audits: RecordedWorld['audits']) => watchOnce(t, {}, { tip, audits }).at(-1);
  assert.equal(
    last([later, [again, failed]]),
    '  awaiting audit #714 at 97ce7fea: audit_red 97ce7fea (repository owner)',
  );
  // Nobody may ask for the job of the known run, and a list too short to show it changes nothing.
  assert.equal(last([later, [auditRun(TIP)]]), '  counted #714 at 97ce7fea');
  assert.equal(last([later]), '  counted #714 at 97ce7fea');
});

test('an entry of the live queue that no intent explains stops the target', (t) => {
  assert.match(
    watchOnce(t, { groups: [[900, padded('beef0001')]] })[1]!,
    /^ {2}hold: foreign_queue_entry #900 \(repository owner\), queue_busy/u,
  );
});

const AUDITS: readonly [name: string, result: string, run: object | null, ...jobs: Job[]][] = [
  ['its job succeeded', 'green', {}, AUDIT],
  [
    'its job failed in the latest attempt',
    'red',
    { run_attempt: 2 },
    { ...AUDIT, conclusion: 'failure', attempt: 2 },
  ],
  ['its run failed around the job', 'red', { conclusion: 'failure' }, AUDIT],
  ['its run has not ended', 'pending', { status: 'in_progress', conclusion: null }, AUDIT],
  ['the job is of another attempt', 'unreadable', { run_attempt: 2 }, AUDIT],
  ['the job is of another commit', 'unreadable', {}, { ...AUDIT, commit: padded('c0ffee01') }],
  ['the run names no attempt', 'unreadable', { run_attempt: null }, AUDIT],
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
    const answer = changed ? runsAnswer(auditRun(TIP, { ...changed })) : runsAnswer();
    const runs = auditRuns(answer);
    assert.equal(auditEvidence(TIP, runs, () => jobsAnswer(TIP, ...jobs))?.result, result);
  });

test('the newest audit run decides, whatever an older one says', () => {
  const runs = auditRuns(runsAnswer(auditRun(TIP), auditRun(TIP, { id: 301 })));
  const decided = auditEvidence(TIP, runs, (id) =>
    jobsAnswer(TIP, { ...AUDIT, conclusion: id === 301 ? 'failure' : 'success' }),
  );
  assert.deepEqual([decided?.result, decided?.run], ['red', 301]);
});

test('the attempt is that of the run, also before its job is there', () => {
  const run = auditRun(TIP, { run_attempt: 3, status: 'queued', conclusion: null });
  const runs = auditRuns(runsAnswer(run));
  const { attempt, result } = auditEvidence(TIP, runs, () => jobsAnswer(TIP))!;
  assert.deepEqual([attempt, result], [3, 'pending']);
});
