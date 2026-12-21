import { mergedPull, store } from './support/timing-pull.ts';
import assert from 'node:assert/strict';

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  recordGap,
} from '@temrax/telemetry';

import { eventsOf, fixtureObject, recordOf, telemetry } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { checkCounts } from '../src/observe-checks.ts';
import type { Host } from '../src/host.ts';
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

function projectWithRecords(
  t: TestContext,
  mode: 'required' | 'observing',
  change?: 'missing' | 'moved' | 'conflict' | 'damaged' | 'other-tree' | 'unknown' | 'advanced',
) {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 }, {}, change === 'advanced');
  for (const folder of ['queue', 'results']) mkdirSync(join(world.root, folder));
  const { repository, merged: head } = project;
  const rev = (name: string) => git(repository, null, 'rev-parse', name);
  const group = rev('main');
  const base = rev('main^');
  const tree = rev('main^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: 11, base, head };
  const green = fixtureObject('green-record-v1.json');
  Object.assign(green.binding, { head: group, base, tree });
  green.mode = mode;
  const proof = JSON.stringify(green);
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
  gate.inputs.verify = sha(proof);
  const decision = parseGovernanceRecord(JSON.stringify(gate), 'gate-decision');
  if (change !== 'advanced') store(repository, 'decisions', [canonicalGovernanceText(decision)]);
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

  const result = fixtureObject('verify-result-v1.json');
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
  const collect = async (
    options: readonly string[] = args.slice(7),
    host: Host = world.host,
    main = MAIN,
  ) => {
    const baseArgs = args.slice(0, 7);
    baseArgs[4] = main;
    assert.equal(await run([...baseArgs, '--root', project.store, ...options], host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(project.store, line.reportJson), 'utf8'),
    );
    const journal = await readJournal(
      fileDestination(streamLayout(project.store, { namespace: 'observation' }, 'operational')),
    );
    assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
    return {
      line,
      delivery: report.deliveries[0]!,
      events: journal.entries.map((item) => item.event),
      sources: report.run!.sources,
      awaiting: report.run!.routerResultsAwaitingBinding,
      group,
      head,
    };
  };
  return Object.assign(collect, {
    world,
    project,
    subject,
    group,
    green,
    result,
    verdict,
    options: args.slice(7),
  });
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
  assert.equal(line.checksAtSameKey, 0);
  assert.deepEqual(line.checkCoverage, {
    reviewJobs: { comparable: 0, unavailable: 2, repeated: null },
    verifySteps: { comparable: 1, unavailable: 0, repeated: 0 },
  });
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
  assert.equal(replay.line.checksAtSameKey, null);
  assert.equal(replay.delivery.gateAgreement, 'equal');
  assert.equal(delivery.process.reviewRounds, 1);
  assert.deepEqual(replay.delivery.process, delivery.process);
  assert.equal(replay.line.appended, 0);
  assert.deepEqual(replay.events, events);
});

test('a marked result at Q binds but supplies neither a verification outcome nor a step', async (t) => {
  const collect = projectWithRecords(t, 'required');
  collect.world.file('results/verify-result.json', '\uFEFF' + JSON.stringify(collect.result));
  const { line, delivery, events } = await collect();
  assert.deepEqual([line.verifyResultsAwaitingBinding, delivery.state], [0, 'not_checked']);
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
  assert.ok(!events.some((event) => event.source.adapter === 'verify-timing'));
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
    const { delivery, events, line } = await projectWithRecords(t, 'required', failure)();
    assert.equal(line.checksAtSameKey, null);
    assert.deepEqual(line.checkCoverage.verifySteps, {
      comparable: 0,
      unavailable: 1,
      repeated: null,
    });
    assert.equal(delivery.state, 'checked');
    assert.equal(events.filter((event) => event.kind === 'verification_outcome').length, 1);
    assert.ok(!events.some((event) => event.kind === 'verification_step'));
    assert.ok(
      events.some((event) => event.kind === 'gap' && event.source.adapter === 'verify-step'),
    );
  });

test('checks at one key count distinct starts across heads, even before landing', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, verdict } = collect;
  const unit = { path: 'src/main.ts', base: null, candidate: sha('one') };
  const key = {
    judged: [unit],
    imports: [],
    order: sha('order'),
    profile: sha('profile'),
    rules: sha('rules'),
  };
  const records: string[] = [];
  function record(job: string, base: string, head: string, pullRequest = 11, contentKey = key) {
    records.push(
      JSON.stringify({
        ...verdict,
        schemaVersion: 4,
        contentKey,
        toolRevision: '1.0.0',
        binding: { ...verdict.binding, base: base.repeat(40), head: head.repeat(40), pullRequest },
        job: { ...verdict.job, id: job },
      }),
    );
  }
  // Empty commit, equivalent rebase and disjoint base movement reuse the same original.
  record('first', '1', '2');
  record('first', '1', '3');
  record('first', '4', '5');
  record('first', '6', '5');
  store(project.repository, 'verdicts', records);
  const first = await collect();
  assert.deepEqual(first.line.checkCoverage.reviewJobs, {
    comparable: 1,
    unavailable: 1,
    repeated: 0,
  });
  assert.equal(first.line.checksAtSameKey, 0);
  record('other-input', '6', '7', 11, {
    ...key,
    imports: [],
    judged: [{ ...unit, candidate: sha('two') }],
  });
  record('second', '6', '8', 12, {
    ...key,
    judged: [{ candidate: unit.candidate, path: unit.path, base: null }],
  });
  store(project.repository, 'verdicts', records);
  for (let pass = 0; pass < 2; pass++) {
    const { line } = await collect();
    assert.deepEqual(line.checkCoverage.reviewJobs, { comparable: 3, unavailable: 1, repeated: 1 });
    assert.equal(line.checksAtSameKey, 1);
  }
});

test('a review is comparable only inside its role, authority and complete input set', () => {
  const counts = checkCounts();
  const verdict = fixtureObject('verdict-v1.json');
  const unit = { path: 'lib.ts', base: sha('before'), candidate: sha('after') };
  const key = {
    judged: [unit],
    imports: [],
    order: sha('order'),
    profile: sha('profile'),
    rules: sha('rules'),
  };
  const original = { ...verdict, schemaVersion: 4, contentKey: key, toolRevision: '1.0.0' };
  const binding = verdict.binding;
  const variants = [
    {},
    { team: { account: 'reviewer' } },
    { binding: { ...binding, repository: 'other/project' } },
    { binding: { ...binding, assignment: { ...binding.assignment, role: 'other' } } },
    { readProfile: 'non-strict' },
    { contentKey: { ...key, order: sha('another order') } },
    { contentKey: { ...key, profile: sha('another profile') } },
    { contentKey: { ...key, rules: sha('other view') } },
    { contentKey: { ...key, judged: [], imports: [unit] } },
    { contentKey: { ...key, imports: [{ ...unit, path: 'import.ts' }] } },
    { contentKey: { ...key, judged: [{ ...unit, base: null }] } },
  ];
  for (const [i, change] of variants.entries()) {
    const bytes = JSON.stringify({
      ...original,
      ...change,
      job: { ...verdict.job, id: 'job-' + i },
    });
    counts.review(parseGovernanceRecord(bytes, 'verdict'));
  }
  assert.deepEqual(counts.report(), {
    checksAtSameKey: 0,
    checkCoverage: {
      reviewJobs: { comparable: variants.length, unavailable: 0, repeated: 0 },
      verifySteps: { comparable: 0, unavailable: 0, repeated: null },
    },
  });
});

test('only another successful fresh step inside the same authority repeats a check', () => {
  const counts = checkCounts();
  const step = {
    run: sha('run'),
    candidate: 'a'.repeat(40),
    step: sha('step'),
    record: sha('record'),
    class: 'test',
    attempt: 1,
    origin: 'fresh',
    outcome: 'passed',
    original: null,
  } as const;
  counts.step(false, 'same', step);
  counts.step(false, 'same', step);
  counts.step(true, 'same', { ...step, record: sha('queue') });
  counts.step(false, 'same', {
    ...step,
    origin: 'reused',
    record: sha('reuse'),
    original: step.record,
  });
  counts.step(false, 'same', { ...step, outcome: 'failed', record: sha('retry') });
  counts.step(false, 'different', { ...step, record: sha('changed') });
  assert.equal(counts.report().checksAtSameKey, 0);
  counts.step(false, 'same', { ...step, run: sha('new'), record: sha('new') });
  // A missing run read twice leaves one gap. A known repeat still counts without a review.
  counts.missingStep(sha('missing'));
  counts.missingStep(sha('missing'));
  assert.deepEqual(counts.report(), {
    checksAtSameKey: 1,
    checkCoverage: {
      reviewJobs: { comparable: 0, unavailable: 0, repeated: null },
      verifySteps: { comparable: 4, unavailable: 1, repeated: 1 },
    },
  });
});

type Project = ReturnType<typeof projectWithRecords>;
type Reading = Awaited<ReturnType<Project>>;

function rounds(collect: Project, result?: string) {
  const { project, verdict } = collect;
  const earlier = structuredClone(verdict);
  earlier.binding.assignment.round = 1;
  earlier.job.result = '9'.repeat(64);
  earlier.verdictLine = 'VERDICT: REQUEST_CHANGES';
  if (result) verdict.job.result = result;
  store(project.repository, 'verdicts', [JSON.stringify(verdict), JSON.stringify(earlier)]);
}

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

test('a queue head places router costs exactly once after a squash on a newer base', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { project, options, subject } = collect;
  const tree = (commit: string) => git(project.repository, null, 'rev-parse', commit + '^{tree}');
  assert.notEqual(tree(subject.head), tree(collect.group));

  // Only the queue can connect this result to pull 11. No local decision was stored.
  const results = (name: string) => ['--router-results', join(project.runs, name)];
  const router = (reading: Reading) =>
    reading.events.filter((event) => event.source.adapter === 'router-result');
  const missing = await collect(results('approve'));
  assert.equal(missing.awaiting, 1);
  assert.deepEqual(router(missing), []);

  // An unrelated candidate must not inherit the same queue entry.
  const queue = options.slice(0, 4);
  const other = await collect([...queue, ...results('open')]);
  assert.equal(other.awaiting, 1);
  assert.deepEqual(router(other), []);

  let firstCost;
  for (let pass = 0; pass < 2; pass++) {
    const reading = await collect([...queue, ...results('approve')]);
    if (pass === 0) firstCost = reading.delivery.cost;
    else {
      assert.equal(reading.line.appended, 0);
      assert.deepEqual(reading.delivery.cost, firstCost);
    }
    assert.equal(reading.awaiting, 0);
    // These amounts and the delivery are literal facts of the toy result and Git history.
    const usage = router(reading).flatMap((event) =>
      event.kind === 'usage' ? [[event.context.delivery, event.payload.tokens.input]] : [],
    );
    const costs = router(reading).flatMap((event) =>
      event.kind === 'cost' && event.payload.basis === 'api_equivalent'
        ? [[event.context.delivery, event.payload.amountUsd]]
        : [],
    );
    assert.deepEqual(usage, [['TOY.1', 4000]]);
    assert.deepEqual(costs, [['TOY.1', 0.0123]]);
  }
});

test('a queue head does not place a work result on the same commit', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { world, subject, options } = collect;
  const work = fixtureObject('router-work-result-v2.json');
  work.binding.head = subject.head;
  world.file('results/result.json', JSON.stringify(work));
  const reading = await collect([
    ...options.slice(0, 4),
    '--router-results',
    join(world.root, 'results'),
  ]);
  assert.equal(reading.awaiting, 1);
});

test('a queue head with incompatible landing claims stays unassigned', async (t) => {
  const collect = projectWithRecords(t, 'required', 'advanced');
  const { world, project, options, group, subject } = collect;
  const args = [...options.slice(0, 4), '--router-results', join(project.runs, 'approve')];
  const run = (name: string) => JSON.parse(readFileSync(join(world.root, 'queue', name), 'utf8'));
  const entry = run('queue-run.json');
  const gate = run('decision.json');
  const pending = async () => {
    const reading = await collect(args);
    assert.equal(reading.awaiting, 1);
    assert.ok(!reading.events.some((event) => event.source.adapter === 'router-result'));
  };
  const moved = structuredClone(entry);
  moved.entry.last.entry.entry = 'different';
  world.file('queue/queue-run.json', JSON.stringify(moved));
  await pending();
  world.file('queue/queue-run.json', JSON.stringify(entry));

  git(project.repository, null, 'commit', '--allow-empty', '-m', 'TOY.2 Another landing (#12)');
  const second = git(project.repository, null, 'rev-parse', 'main');
  // The empty commit has the same tree as its parent. Neither tree is the reviewed tree.
  function addClaim(folder: string, head: string) {
    const pair = structuredClone(entry);
    const decision = structuredClone(gate);
    const change = { head, base: group, pullRequest: 12 };
    Object.assign(decision.subject, change);
    Object.assign(pair, change, { group: second });
    for (const read of [pair.entry.first, pair.entry.last])
      Object.assign(read.entry, { pull: 12, head });
    pair.decision.digest = governanceRecordDigest(
      parseGovernanceRecord(JSON.stringify(decision), 'gate-decision'),
    );
    mkdirSync(join(world.root, 'queue', folder));
    world.file('queue/' + folder + '/queue-run.json', JSON.stringify(pair));
    world.file('queue/' + folder + '/decision.json', JSON.stringify(decision));
  }
  addClaim('second', subject.head);
  await pending();
  // A disagreement about the second landing cannot erase its earlier claim on this head.
  addClaim('conflict', project.open);
  await pending();
});

function baseline(collect: Project) {
  const { world, project, subject, result } = collect;
  // A result on H already binds through Git without the new sources.
  world.file('results/verify-result.json', JSON.stringify({ ...result, candidate: subject.head }));
  return [
    '--verify-results',
    join(world.root, 'results'),
    '--router-results',
    join(project.runs, 'approve'),
  ];
}

function originalFacts({ delivery, events }: Reading) {
  return {
    state: delivery.state,
    reasons: delivery.reasons,
    measurements: events.filter(
      (event) =>
        event.kind === 'verification_outcome' ||
        (event.kind === 'review_outcome' && event.source.adapter === 'router-result'),
    ),
  };
}

test('a router approval keeps its identity and answer with and without its own store verdict', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, subject, options } = collect;
  const original = baseline(collect);
  const before = await collect(original);
  assert.equal(before.delivery.state, 'checked');
  assert.equal(originalFacts(before).measurements.length, 2);
  const routerOnly = await collect([...original, '--record-repository', subject.repository]);
  assert.deepEqual(originalFacts(routerOnly), originalFacts(before));
  assert.ok(!routerOnly.events.some((event) => event.source.adapter === 'review-verdict'));
  const digest = sha(readFileSync(join(project.runs, 'approve', 'result.json'), 'utf8'));
  rounds(collect, digest);
  // Even when only the store is read again, the router outcome is still in the journal.
  const linked = await collect(options.slice(0, 4));
  assert.ok(
    linked.events.some(
      (event) =>
        event.kind === 'review_outcome' &&
        event.source.adapter === 'review-verdict' &&
        event.payload.result === digest,
    ),
  );
  assert.deepEqual(originalFacts(linked), originalFacts(before));
  assert.equal(before.delivery.process.reviewRounds, null);
  assert.equal(linked.delivery.process.reviewRounds, 2);
  assert.ok(
    linked.delivery.process.roles?.some(
      (run) => run.role === collect.verdict.binding.assignment.role && run.client === 'router',
    ),
  );
  assert.equal((await collect([...original, ...options.slice(0, 4)])).line.appended, 0);
});

for (const mismatch of ['head', 'pull'] as const) {
  test('a verdict for a different ' + mismatch + ' cannot approve the delivery', async (t) => {
    const collect = projectWithRecords(t, 'required');
    const { project, verdict } = collect;
    if (mismatch === 'head') verdict.binding.head = project.open;
    else verdict.binding.pullRequest = 12;
    store(project.repository, 'verdicts', [JSON.stringify(verdict)]);
    const reading = await collect();
    assert.equal(reading.delivery.state, 'not_checked');
    assert.deepEqual(reading.delivery.reasons, ['review_missing']);
    assert.ok(
      !reading.events.some(
        (event) => event.kind === 'review_outcome' && event.payload.operation === 'review',
      ),
    );
    assert.ok(
      reading.events.some(
        (event) => event.kind === 'review_outcome' && event.payload.operation === 'qa',
      ),
    );
    assert.equal((await collect()).line.appended, 0);
  });

  test(
    'a request for changes on a different ' + mismatch + ' leaves a measured approval intact',
    async (t) => {
      const collect = projectWithRecords(t, 'required');
      const { project, verdict, options } = collect;
      const original = baseline(collect);
      const before = await collect(original);
      assert.equal(before.delivery.state, 'checked');
      verdict.verdictLine = 'VERDICT: REQUEST_CHANGES';
      if (mismatch === 'head') verdict.binding.head = project.open;
      else verdict.binding.pullRequest = 12;
      store(project.repository, 'verdicts', [JSON.stringify(verdict)]);
      const withStore = await collect([...original, ...options.slice(0, 4)]);
      assert.deepEqual(originalFacts(withStore), originalFacts(before));
      assert.ok(
        !withStore.events.some(
          (event) => event.kind === 'review_outcome' && event.source.adapter === 'review-verdict',
        ),
      );
    },
  );
}

test('a title alone cannot bind a store, a matching pull timeline can', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world, subject, project, group, result } = collect;
  world.file(
    'results/verify-result.json',
    JSON.stringify({ ...result, candidate: project.merged }),
  );
  const options = [
    '--record-repository',
    subject.repository,
    '--verify-results',
    join(world.root, 'results'),
  ];
  const first = await collect(options);
  assert.equal(first.delivery.state, 'not_checked');
  assert.equal(first.line.recordsAwaitingBinding, 3);
  assert.ok(
    !first.events.some(
      (event) => event.kind === 'review_outcome' || event.kind === 'gate_decision',
    ),
  );
  const answers = JSON.parse(
    readFileSync(
      new URL('../../ci-github-actions/test/fixtures/pull-facts.json', import.meta.url),
      'utf8',
    ),
  );
  const repo = answers.timeline.data.repository;
  repo.nameWithOwner = subject.repository;
  repo.pullRequest.headRefOid = subject.head;
  repo.pullRequest.mergeCommit.oid = group;
  const host: Host = {
    ...world.host,
    github: () => ({
      async run(args) {
        const response =
          args[1] === 'graphql'
            ? args.some((arg) => arg.includes('baseRefName'))
              ? mergedPull(subject.head, subject.base)
              : answers.timeline
            : args.at(-1)!.includes('event=pull_request')
              ? answers.ci
              : answers.group;
        return { exit: 0, stdout: recordOf(response).bytes };
      },
    }),
  };
  const linked = await collect([...options, '--github-repository', subject.repository], host);
  assert.equal(linked.delivery.state, 'checked');
  assert.equal(linked.line.recordsAwaitingBinding, 0);
  assert.ok(
    linked.events.some(
      (event) => event.kind === 'gate_decision' && event.payload.origin === 'local',
    ),
  );
});

test('a queue pair and store records await landing, then enter the journal once', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { project, world, options, subject } = collect;
  git(project.repository, null, 'branch', 'before-landing', subject.base);
  const pending = await collect(options, world.host, 'refs/heads/before-landing');
  assert.equal(pending.line.recordsAwaitingBinding, 4);
  const adapters = new Set(['review-verdict', 'role-result', 'gate-local', 'gate-queue']);
  assert.ok(!pending.events.some((event) => adapters.has(event.source.adapter)));
  const landed = await collect();
  assert.equal(landed.delivery.state, 'checked');
  assert.equal(landed.line.recordsAwaitingBinding, 0);
  for (const adapter of adapters) {
    const records = landed.events.filter((event) => event.source.adapter === adapter);
    assert.equal(records.length, 1, adapter);
    assert.notEqual(records[0]!.kind, 'gap');
  }
  assert.equal((await collect()).line.appended, 0);
});

test('a refusal added earlier in the walk cannot renumber an unreadable queue entry', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world } = collect;
  const root = join(world.root, 'queue');
  symlinkSync(join(world.root, 'results'), join(root, 'z-unreadable'), 'junction');
  const first = await collect();
  const gaps = (reading: Reading) =>
    reading.events.filter((event) => event.source.adapter === 'gate-queue' && event.kind === 'gap');
  assert.equal(gaps(first).length, 1);
  mkdirSync(join(root, 'a-missing'));
  world.file('queue/a-missing/queue-run.json', '{}');
  const next = await collect();
  assert.equal(next.line.appended, 1);
  assert.equal(gaps(next).length, 2);
  assert.equal((await collect()).line.appended, 0);
});

test('a local green pointer selects only its two records in a mixed evidence store', async (t) => {
  const collect = projectWithRecords(t, 'required');
  const { world, subject, green, result } = collect;
  const options = baseline(collect);
  const before = await collect(options);
  assert.equal(before.delivery.state, 'checked');
  green.binding.head = subject.head;
  const proof = JSON.stringify(green);
  const folder = join(world.root, 'journal', 'a'.repeat(32), green.run);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'green'), JSON.stringify({ green: sha(proof) }) + '\n');
  world.file('evidence/' + sha(proof), proof);
  const bound = [...options, '--verify-evidence', world.root];
  const first = await collect(bound);
  assert.deepEqual(originalFacts(first), originalFacts(before));
  assert.equal(first.events.filter((event) => event.kind === 'verification_step').length, 1);
  assert.equal(
    first.events.find((event) => event.kind === 'verification_outcome')!.payload.run,
    sha('verify-run\n' + result.run),
  );
  for (const blob of [
    'report bytes\0',
    JSON.stringify({ kind: 'execution', run: green.run }),
    'x'.repeat(8 * 1024 * 1024 + 1),
  ])
    world.file('evidence/' + sha(blob), blob);
  const mixed = await collect([...bound, '--record-repository', subject.repository]);
  assert.deepEqual(originalFacts(mixed), originalFacts(first));
  assert.deepEqual(
    mixed.events.filter((event) => event.source.adapter === 'verify-step'),
    first.events.filter((event) => event.source.adapter === 'verify-step'),
  );
  assert.deepEqual(
    mixed.sources.find((source) => source.adapter === 'verify-step'),
    { adapter: 'verify-step', read: 2, refused: 0, lines: 0, outside: 0, outsideMembers: [] },
  );
  assert.ok(
    !mixed.events.some((event) => event.kind === 'gap' && event.source.adapter === 'verify-step'),
  );
  assert.equal((await collect(bound)).line.appended, 0);
});
