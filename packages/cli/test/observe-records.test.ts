import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  compareGateDecisions,
  fileDestination,
  journalLines,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import {
  gitMergeSource,
  localGateSource,
  queueGateSourceFor,
  readTelemetryRecord,
} from '@temrax/telemetry';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { eventsOf, fixtureObject, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// The local and queue decisions for pull request 212 share this canonical digest.
// Changing a reason must break agreement even when the decision word stays the same.
test('M7.6c: the journal reproduces the recorded agreement of pull request 212', () => {
  const delivery = 'M7.6c';
  const caller = { ...telemetry, context: { delivery } };
  const recorded = fixtureObject('decision-212.json');
  const decision = parseGovernanceRecord(JSON.stringify(recorded), 'gate-decision');
  assert.equal(
    governanceRecordDigest(decision),
    '55e5590daa2fdbf0fec67d3440b13c5575d11815a2b024bd41bc1cd755f81572',
  );
  const queue = fixtureObject('queue-run-212.json');
  const run = sha(['queue-run', sha('repository\ntemrax/temrax'), '48809174327'].join('\n'));
  const queueLines = readTelemetryRecord(queueGateSourceFor(recordOf(recorded)), recordOf(queue), {
    ...telemetry,
    context: { delivery, run },
  });
  const landing = readTelemetryRecord(
    gitMergeSource,
    recordOf(fixtureObject('merge-212.json')),
    caller,
  );
  const compare = (local: object, remote = queueLines) => {
    const lines = [
      ...landing,
      ...readTelemetryRecord(localGateSource, recordOf(local), caller),
      ...remote,
    ];
    const journal = journalLines(null, eventsOf(lines), telemetry.observedAt, false);
    assert.equal(journal.refused, 0);
    return compareGateDecisions(journal.lines, 'operational', delivery);
  };
  assert.equal(compare(recorded), 'equal');
  assert.equal(compare({ ...recorded, reasons: recorded.reasons.slice(1) }), 'different');
  assert.equal(compare(recorded, queueLines.slice(0, -1)), 'unknown');
  assert.equal(compare(recorded, []), 'unknown');
});

function store(repository: string, ref: string, records: readonly string[]) {
  const write = (args: string[], input: string) =>
    execFileSync(testGit, args, { cwd: repository, input, encoding: 'utf8' }).trim();
  const entries = records.map(
    (text) =>
      '100644 blob ' + write(['hash-object', '-w', '--stdin'], text) + '\t' + sha(text) + '\n',
  );
  const tree = write(['mktree'], entries.join(''));
  const commit = git(repository, '2030-01-02T00:00:00Z', 'commit-tree', tree, '-m', 'toy record');
  git(repository, null, 'update-ref', 'refs/temrax/' + ref, commit);
}

function projectWithRecords(
  t: TestContext,
  mode: 'required' | 'observing',
  change?: 'missing' | 'moved' | 'conflict' | 'damaged' | 'other-tree' | 'unknown',
) {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  for (const folder of ['queue', 'results']) mkdirSync(join(world.root, folder));
  const { repository, merged: head } = project;
  const rev = (name: string) => git(repository, null, 'rev-parse', name);
  const group = rev('main');
  const base = rev('main^');
  const tree = rev('main^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: 11, base, head };
  const verdict = fixtureObject('verdict-v1.json');
  Object.assign(verdict.binding, subject);
  const role = fixtureObject('role-result-v1.json');
  Object.assign(role.binding, subject);
  const reviews = [JSON.stringify(verdict)];
  if (change === 'unknown') reviews.push(JSON.stringify({ ...verdict, schemaVersion: 29 }));
  if (change === 'conflict')
    reviews.push(JSON.stringify({ ...verdict, verdictLine: 'VERDICT: REQUEST_CHANGES' }));
  store(repository, 'verdicts', reviews);
  store(repository, 'results', [JSON.stringify(role)]);
  const gate = fixtureObject('decision-212.json');
  gate.subject = { ...subject, tree };
  Object.assign(gate, { decision: 'merge', effectLevel: 'required', disclosures: [], reasons: [] });
  gate.inputs.verify = '4'.repeat(64);
  const decision = parseGovernanceRecord(JSON.stringify(gate), 'gate-decision');
  store(repository, 'decisions', [canonicalGovernanceText(decision)]);
  const queue = fixtureObject('queue-run-212.json');
  Object.assign(queue, subject, { group, tree: { group: tree, merge: tree } });
  queue.records.recorded.repository = subject.repository;
  Object.assign(queue, { exit: 0, outcome: 'passed' });
  queue.decision = {
    decision: gate.decision,
    effectLevel: gate.effectLevel,
    reasons: [],
    disclosures: [],
    required: gate.required,
    digest: governanceRecordDigest(decision),
  };
  for (const read of [queue.entry.first, queue.entry.last])
    Object.assign(read.entry, { pull: 11, head });
  if (change === 'moved') queue.entry.last.entry.entry = 'other';
  world.file('queue/queue-run.json', JSON.stringify(queue));
  world.file('queue/decision.json', JSON.stringify(gate));

  const green = fixtureObject('green-record-v1.json');
  const result = fixtureObject('verify-result-v1.json');
  Object.assign(green.binding, { head: group, base, tree });
  green.mode = mode;
  Object.assign(result, {
    mode,
    run: sha(green.run),
    candidate: group,
    base,
    tree,
    gateValid: mode === 'required' ? true : null,
    counts: { obligations: 1, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 0, cases: 12 },
  });
  result.plan.basePlan = green.binding.basePlan;
  if (change === 'other-tree') result.tree = 'e'.repeat(40);
  world.file('results/verify-result.json', JSON.stringify(result));
  const proof = JSON.stringify(green);
  mkdirSync(join(world.root, 'evidence', sha(proof).slice(0, 2)), { recursive: true });
  world.file('evidence/' + sha(proof).slice(0, 2) + '/' + sha(proof), proof);
  const step = JSON.stringify(fixtureObject('step-record-v1.json'));
  if (change !== 'missing') world.file('evidence/' + sha(step), change === 'damaged' ? '{' : step);

  const args = [
    'observe',
    '--repository',
    repository,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
    '--record-repository',
    subject.repository,
    '--queue-runs',
    join(world.root, 'queue'),
    '--verify-results',
    join(world.root, 'results'),
    '--verify-evidence',
    join(world.root, 'evidence'),
  ];
  return async (withRecords = true) => {
    assert.equal(await run(withRecords ? args : args.slice(0, 7), world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(repository, line.reportJson), 'utf8'),
    );
    const journal = await readJournal(
      fileDestination(streamLayout(repository, { namespace: 'observation' }, 'operational')),
    );
    assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
    return {
      line,
      delivery: report.deliveries[0]!,
      events: journal.entries.map((item) => item.event),
      group,
      head,
    };
  };
}

test('Q keeps its own candidate and binds through the queue entry to H and the landed pull', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { line, delivery, events, head, group } = await collect();
  assert.deepEqual(
    [line.verifyResultsAwaitingBinding, delivery.gateAgreement, delivery.state],
    [0, 'equal', 'checked'],
  );
  const verification = events.find((event) => event.kind === 'verification_outcome');
  const step = events.find((event) => event.kind === 'verification_step');
  const gate = events.find(
    (event) => event.kind === 'gate_decision' && event.payload.origin === 'queue',
  );
  assert.ok(verification && step && gate?.kind === 'gate_decision');
  assert.deepEqual(
    [verification.payload.candidate, step.payload.candidate, gate.payload.subject.head],
    [group, group, head],
  );
  assert.equal(step.payload.run, verification.payload.run);
  assert.deepEqual(
    events
      .filter((event) => event.kind === 'review_outcome')
      .map((event) => event.source.adapter)
      .sort(),
    ['review-verdict', 'role-result'],
  );
  assert.equal((await collect()).line.appended, 0);
  assert.equal((await collect(false)).delivery.gateAgreement, 'equal');
});

test('the observing writer leaves the gate unknown and the same delivery unchecked', async (t) => {
  const { delivery, events } = await projectWithRecords(t, 'observing')();
  const verification = events.find((event) => event.kind === 'verification_outcome');
  assert.ok(verification?.schemaVersion === 2);
  assert.deepEqual(
    [verification.payload.mode, verification.payload.gateValid, delivery.state],
    ['observing', null, 'not_checked'],
  );
});

test('a changed queue entry cannot bind the candidate even though its commit landed', async (t) => {
  const { line, delivery, events } = await projectWithRecords(t, 'required', 'moved')();
  assert.deepEqual(
    [line.verifyResultsAwaitingBinding, delivery.state, delivery.gateAgreement],
    [1, 'not_checked', 'unknown'],
  );
  assert.ok(!events.some((event) => event.kind === 'verification_outcome'));
  assert.ok(events.some((event) => event.kind === 'gap' && event.source.adapter === 'gate-queue'));
});

test('a result at Q still has to name the landed tree', async (t) => {
  const { delivery, line, events } = await projectWithRecords(t, 'required', 'other-tree')();
  assert.deepEqual(
    [line.verifyResultsAwaitingBinding, delivery.gateAgreement, delivery.state],
    [1, 'equal', 'not_checked'],
  );
  assert.ok(
    events.some(
      (event) =>
        event.kind === 'gap' &&
        event.source.adapter === 'verify-result' &&
        event.payload.dimension === 'attribution',
    ),
  );
});

test('an unlisted store record leaves the other verdict in the same store intact', async (t) => {
  const { delivery, events } = await projectWithRecords(t, 'required', 'unknown')();
  assert.equal(delivery.state, 'checked');
  assert.ok(
    events.some(
      (event) =>
        event.kind === 'gap' &&
        event.source.adapter === 'review-verdict' &&
        event.payload.reason === 'unknown_format_version',
    ),
  );
});

test('a conflict leaves the review round unresolved and its sibling source intact', async (t) => {
  const { delivery, events } = await projectWithRecords(t, 'required', 'conflict')();
  assert.equal(delivery.state, 'not_checked');
  assert.ok(
    !events.some(
      (event) => event.kind === 'review_outcome' && event.payload.operation === 'review',
    ),
  );
  assert.ok(
    events.some((event) => event.kind === 'gap' && event.source.adapter === 'review-verdict'),
  );
  assert.ok(
    events.some((event) => event.kind === 'review_outcome' && event.payload.operation === 'qa'),
  );
});

for (const failure of ['missing', 'damaged'] as const)
  test(failure + ' step leaves the outcome and the delivery untouched', async (t) => {
    const { delivery, events } = await projectWithRecords(t, 'required', failure)();
    assert.equal(delivery.state, 'checked');
    assert.equal(events.filter((event) => event.kind === 'verification_outcome').length, 1);
    assert.ok(!events.some((event) => event.kind === 'verification_step'));
    assert.ok(
      events.some((event) => event.kind === 'gap' && event.source.adapter === 'verify-step'),
    );
  });
