// What the read-only view makes of GitHub's answers. No test reaches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { auditEvidence, auditRuns, observeGitHub } from '../delivery-controller/github.ts';
import { run } from '../delivery-controller/main.ts';
import { handoffOf, padded, PILOT_TARGET, pilotPull } from '../delivery-controller/pilot.ts';
import { stage } from '../delivery-controller/scenarios.ts';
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
const gateJobs = (...jobs: Job[]) => jobsAnswer(200, HEAD, ...jobs);
const auditJobs = (...jobs: Job[]) => jobsAnswer(300, TIP, ...jobs);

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
    gateJobs: gateJobs(GATE),
  };
  const state = ['--state', folder];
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
  const skipped = { gateJobs: gateJobs(plan, { ...GATE, conclusion: 'skipped' }) };
  assert.match(watchOnce(t, skipped)[1]!, /queue_gate_skipped \(package owner worker-3\)/u);
});

test('a green job does not outweigh its run: neither a failed one nor a later attempt', (t) => {
  const failed = { gateRun: { conclusion: 'failure' } };
  assert.match(watchOnce(t, failed)[1]!, /queue_gate_red \(package owner worker-3\)/u);
  const second = {
    gateRun: { run_attempt: 2 },
    gateJobs: gateJobs({ ...GATE, attempt: 2 }),
  };
  const third = {
    gateRun: { run_attempt: 3, status: 'queued', conclusion: null },
    gateJobs: gateJobs(),
  };
  assert.doesNotMatch(watchOnce(t, second)[1]!, /queue_gate/u);
  assert.match(watchOnce(t, second, third)[1]!, /queue_gate_pending \(machine check\)/u);
  // The third attempt failed, and its job answer contradicts it: from then on the second is old.
  const contradictory = { ...second, gateRun: { run_attempt: 3, conclusion: 'failure' } };
  assert.match(watchOnce(t, second, contradictory)[1]!, /queue_gate_unreadable/u);
  assert.match(watchOnce(t, second, contradictory, second)[1]!, /queue_gate_superseded/u);
});

test('a counted delivery is judged anew when its audit runs again, and not read again before', (t) => {
  const tip = padded('c0ffee01');
  const later = [auditRun(tip, { id: 301 }), AUDIT] as const;
  const again = auditRun(TIP, { run_attempt: 2, conclusion: 'failure' });
  const failed = { ...AUDIT, attempt: 2, conclusion: 'failure' };
  const last = (...lists: RecordedWorld['audits'][]) =>
    watchOnce(t, {}, ...lists.map((audits) => ({ tip, audits }))).at(-1);
  const awaiting = (reason: string) =>
    new RegExp(`^ {2}awaiting audit #714 at 97ce7fea: audit_${reason} 97ce7fea`, 'u');
  assert.match(last([later, [again, failed]])!, awaiting('red'));
  // Nobody may ask for the job of the known run, and a list too short to show it changes nothing.
  assert.equal(last([later, [auditRun(TIP)]]), '  counted #714 at 97ce7fea');
  assert.equal(last([later]), '  counted #714 at 97ce7fea');
  // The same run and attempt ended otherwise, or the list cannot be read: it counts no longer.
  const otherwise = [later, [auditRun(TIP, { conclusion: 'failure' }), AUDIT]] as const;
  assert.match(last(otherwise)!, awaiting('ambiguous'));
  assert.match(last(otherwise, [later, [auditRun(TIP), AUDIT]])!, awaiting('ambiguous'));
  const unreadable = [later, [auditRun(padded('beef0001'), { run_attempt: null })]] as const;
  assert.match(last(unreadable)!, awaiting('unreadable'));
  assert.equal(last(unreadable, [later]), '  counted #714 at 97ce7fea');
  // An older run in the list, and not the known one: that list is not merely too short.
  assert.match(last([later, [auditRun(padded('beef0001'), { id: 299 })]])!, awaiting('missing'));
});

test('a known end does not stand in for a run that is running again', (t) => {
  const tip = padded('c0ffee01');
  const later = [auditRun(tip, { id: 301 }), AUDIT] as const;
  const running = { status: 'in_progress', conclusion: null };
  const again = {
    tip,
    audits: [later, [auditRun(TIP, running), { ...AUDIT, ...running }]] as const,
  };
  for (const worlds of [[again], [again, again]])
    assert.match(watchOnce(t, {}, ...worlds).at(-1)!, /audit_pending 97ce7fea/u);
});

test('a run that ended otherwise than it is known to have stays ambiguous without its job', (t) => {
  const tip = padded('c0ffee01');
  const failed = { conclusion: 'failure' };
  // Its job answer is about another attempt, so nobody can read it.
  const audit = [auditRun(TIP, failed), { ...AUDIT, attempt: 9 }] as const;
  const later = [auditRun(tip, { id: 301 }), AUDIT] as const;
  const landed = [
    { tip, audits: [later, audit] },
    { tip, audits: [later] },
  ] as const;
  assert.match(watchOnce(t, {}, ...landed).at(-1)!, /audit #714 at 97ce7fea: audit_ambiguous/u);
  assert.match(watchOnce(t, {}, { audits: [audit] }, {})[1]!, /hold: audit_ambiguous 97ce7fea/u);
  const gate = { gateRun: failed, gateJobs: gateJobs({ ...GATE, attempt: 9 }) };
  assert.match(watchOnce(t, {}, gate, {})[1]!, /queue_gate_ambiguous \(repository owner\)/u);
});

test('two handoffs of one head are read once, and every reading has an ID of its own', () => {
  const pull = pilotPull(713);
  const handoffs = ['713-1', '713-2'].map((attempt) => handoffOf(pull, 'worker-3', { attempt }));
  const pulls = new Map([[713, { head: HEAD, landed: null }]]);
  const reader = recordedReader({ tip: TIP, pulls, gateJobs: gateJobs(GATE) });
  const asked: string[] = [];
  const get = (path: string) => (asked.push(path), reader.get(path));
  const known = stage([], handoffs).journal.state.targets[0];
  const { id } = observeGitHub({ ...reader, get }, PILOT_TARGET, known, 2);
  assert.deepEqual(asked, [...new Set(asked)]);
  assert.notEqual(observeGitHub(reader, PILOT_TARGET, known, 2).id, id);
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
  ['the job is of another run', 'unreadable', {}, { ...AUDIT, run: 299 }],
  ['the run names no attempt', 'unreadable', { run_attempt: null }, AUDIT],
  ['the run does not say what started it', 'unreadable', { event: null }, AUDIT],
  ['the run names no workflow', 'unreadable', { path: null }, AUDIT],
  ['the run names no branch', 'unreadable', { head_branch: null }, AUDIT],
  ['the run names no commit', 'unreadable', { head_sha: 'x' }, AUDIT],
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
    const read = auditEvidence(TIP, runs, () => auditJobs(...jobs));
    assert.equal(read.result, result);
    // A run that the list names is kept, also when its job cannot be read.
    if (runs?.some(({ commit }) => commit === TIP)) assert.equal(read.run, 300);
  });

test('the newest audit run decides, whatever an older one says', () => {
  const runs = auditRuns(runsAnswer(auditRun(TIP), auditRun(TIP, { id: 301 })));
  const decided = auditEvidence(TIP, runs, (id) =>
    jobsAnswer(id, TIP, { ...AUDIT, conclusion: id === 301 ? 'failure' : 'success' }),
  );
  assert.deepEqual([decided.result, decided.run], ['red', 301]);
});

test('the attempt is that of the run, also before its job is there', () => {
  const run = auditRun(TIP, { run_attempt: 3, status: 'queued', conclusion: null });
  const runs = auditRuns(runsAnswer(run));
  const { attempt, result } = auditEvidence(TIP, runs, () => auditJobs());
  assert.deepEqual([attempt, result], [3, 'pending']);
});
