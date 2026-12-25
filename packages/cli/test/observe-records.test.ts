import assert from 'node:assert/strict';
import test from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import {
  collect as drain,
  compareGateDecisions,
  createInbox,
  fileDestination,
  journalLines,
  readJournal,
  streamLayout,
} from '@temrax/observer';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import {
  gitMergeSource,
  localGateSource,
  queueGateSourceFor,
  readTelemetryRecord,
  recordGap,
  verdictSource,
} from '@temrax/telemetry';
import { eventsOf, fixtureObject, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { projectWithRecords, rounds, sha } from './support/observe-records.ts';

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
  const timing = events.filter((event) => event.source.adapter === 'verify-timing');
  assert.equal(timing.length, 2);
  for (const event of timing) {
    assert.ok(event.kind === 'time_span');
    assert.equal(event.payload.span, verification.payload.run);
    assert.equal(event.context.delivery, delivery.delivery);
  }
  assert.equal(delivery.process.secondsByPhase?.verification, 192.5);
  assert.deepEqual(
    events
      .filter((event) => event.kind === 'review_outcome')
      .map((event) => event.source.adapter)
      .sort(),
    ['review-verdict', 'role-result'],
  );
  assert.equal((await collect()).line.appended, 0);
  const replay = await collect([]);
  assert.equal(replay.delivery.gateAgreement, 'equal');
  assert.equal(delivery.process.reviewRounds, 1);
  assert.deepEqual(replay.delivery.process, delivery.process);
  assert.equal(replay.line.appended, 0);
  assert.deepEqual(replay.events, events);
});

test('a marked result at Q binds but supplies neither a verification outcome nor a step', async (t) => {
  const collect = projectWithRecords(t, 'required');
  collect.world.file('results/verify-result.json', '\uFEFF' + JSON.stringify(collect.result));
  const { line, delivery, events, single } = await collect();
  assert.deepEqual([line.verifyResultsAwaitingBinding, single().checked], [0, false]);
  assert.equal(delivery.state, 'checked');
  const records = events.filter((event) =>
    ['verify-result', 'verify-step'].includes(event.source.adapter),
  );
  assert.deepEqual(records.map((event) => event.source.adapter).sort(), [
    'verify-result',
    'verify-step',
  ]);
  for (const event of records) {
    assert.equal(event.kind, 'gap');
    assert.equal(event.payload.reason, 'invalid_record');
    assert.equal(event.payload.dimension, 'source');
  }
});

test('a marked result at Q with the wrong tree keeps the original file digest in its gap', async (t) => {
  const collect = projectWithRecords(t, 'required', 'other-tree');
  const text = '\uFEFF' + JSON.stringify(collect.result);
  collect.world.file('results/verify-result.json', text);
  const { line, events } = await collect();
  assert.equal(line.verifyResultsAwaitingBinding, 1);
  const expected = recordGap(
    'verify-result',
    { ...telemetry, context: {} },
    sha(text),
    'missing_source',
    'attribution',
  );
  const gap = events.find((event) => event.source.adapter === 'verify-result');
  assert.equal(gap?.eventId, eventsOf([expected])[0]!.eventId);
});

test('the observing writer leaves the gate unknown, so its result alone checks nothing', async (t) => {
  const { single, events } = await projectWithRecords(t, 'observing')();
  const verification = events.find((event) => event.kind === 'verification_outcome');
  assert.ok(verification?.schemaVersion === 2);
  assert.deepEqual(
    [verification.payload.mode, verification.payload.gateValid, single().checked],
    ['observing', null, false],
  );
});

test('a changed queue entry cannot bind the candidate even though its commit landed', async (t) => {
  const { line, delivery, events } = await projectWithRecords(t, 'required', 'moved')();
  assert.deepEqual(
    [line.verifyResultsAwaitingBinding, delivery.state, delivery.gateAgreement],
    [1, 'not_checked', 'unknown'],
  );
  assert.ok(!events.some((event) => event.kind === 'verification_outcome'));
  assert.ok(!events.some((event) => event.source.adapter === 'verify-timing'));
  assert.ok(events.some((event) => event.kind === 'gap' && event.source.adapter === 'gate-queue'));
});

test('a result at Q still has to name the landed tree', async (t) => {
  const { delivery, line, events, single } = await projectWithRecords(
    t,
    'required',
    'other-tree',
  )();
  assert.deepEqual(
    [line.verifyResultsAwaitingBinding, delivery.gateAgreement, single().checked],
    [1, 'equal', false],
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

test('the gap of an older Temrax retires with its own record, and that of another record stays', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, verdict } = collect;
  const root = project.store;
  const settings = observationDefaults;
  const stream = 'operational';
  const destination = fileDestination(streamLayout(root, settings, stream));
  const inbox = createInbox({ root, settings });
  const gapsIn = ({ delivery }: Awaited<ReturnType<typeof collect>>) =>
    delivery.coverage.gapEvents['source/unknown_format_version'] ?? 0;
  // An older version knew neither format. The other verdict is the same one in other bytes.
  const older = { ...verdictSource, formatVersions: ['toy-older'] };
  for (const text of [JSON.stringify(verdict), JSON.stringify(verdict, null, 2)]) {
    const context = { delivery: 'TOY.1', role: verdict.binding.assignment.role };
    const [gap] = readTelemetryRecord(older, recordOf(text), { ...telemetry, stream, context });
    assert.equal(inbox.emit(JSON.parse(gap!)).status, 'written');
  }
  assert.equal((await drain({ root, settings, stream, destination })).appended, 2);
  const { entries: written } = await readJournal(destination);
  assert.equal(gapsIn(await collect([])), 2);

  assert.equal(gapsIn(await collect()), 1);
  const again = await collect();
  assert.deepEqual([gapsIn(again), again.line.appended], [1, 0]);
  // The journal keeps what the older version wrote, and says enough without the record.
  assert.deepEqual((await readJournal(destination)).entries.slice(0, 2), written);
  assert.equal(gapsIn(await collect([])), 1);
});

test('a conflict leaves the review round unresolved and its sibling source intact', async (t) => {
  const { single, events } = await projectWithRecords(t, 'required', 'conflict')();
  assert.equal(single().checked, false);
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

test('only the last round of a store-only assignment decides the review', async (t) => {
  const collect = projectWithRecords(t, 'required');
  rounds(collect);
  const { delivery, events } = await collect();
  assert.equal(delivery.state, 'checked');
  const reviews = events.filter(
    (event) => event.kind === 'review_outcome' && event.source.adapter === 'review-verdict',
  );
  assert.equal(reviews.length, 2);
  assert.equal(delivery.process.reviewRounds, 2);
  assert.ok(
    delivery.process.roles?.some(
      (run) =>
        run.role === collect.verdict.binding.assignment.role &&
        run.model === collect.verdict.profile.used.model &&
        run.effort === collect.verdict.profile.used.effort &&
        run.client === null,
    ),
  );
  assert.ok(reviews.every((event) => event.occurredAt === null));
});
