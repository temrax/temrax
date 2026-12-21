import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { VersionedTelemetrySource } from '@temrax/core/observation';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import {
  attemptSourceFor,
  gitMergeSource,
  greenStepPlan,
  readGreenSteps,
  localGateSource,
  queueGateSourceFor,
  readTelemetryRecord,
  roleResultSource,
  verdictSource,
  verifyResultSource,
} from '../src/index.ts';
import { eventsOf, fixtureObject, gapsOf, kindsOf, recordOf, telemetry } from './support.ts';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const delivery = 'M7.6c';
const decision = fixtureObject('decision-212.json');
const paired = recordOf(decision);
const wrapper = fixtureObject('queue-run-212.json');
const run = sha(['queue-run', sha('repository\ntemrax/temrax'), '48809174327'].join('\n'));
const queue = queueGateSourceFor(paired);
const bound = { ...telemetry, context: { delivery } };
const queued = { ...telemetry, context: { delivery, run } };
const digest = '55e5590daa2fdbf0fec67d3440b13c5575d11815a2b024bd41bc1cd755f81572';

for (const [source, name, context, kind] of [
  [verdictSource, 'verdict-v1', { delivery, role: 'review' }, 'review_outcome'],
  [roleResultSource, 'role-result-v1', { delivery, role: 'qa-look' }, 'review_outcome'],
  [localGateSource, 'decision-212', { delivery }, 'gate_decision'],
  [queue, 'queue-run-212', { delivery, run }, 'gate_decision'],
  [gitMergeSource, 'merge-212', { delivery }, 'merge'],
] as const) {
  test(
    source.adapter + ' admits the recorded format and refuses invalid and unlisted twins',
    () => {
      const input = fixtureObject(name + '.json');
      const read = (body: object | string) =>
        readTelemetryRecord(source, recordOf(body), { ...telemetry, context });
      const [event] = eventsOf(read(input));
      assert.equal(event!.kind, kind);
      assert.equal(event!.schemaVersion, 2);
      assert.equal(event!.source.formatVersion, source.formatVersions[0]);
      assert.deepEqual(event!.context, context);
      assert.deepEqual(gapsOf(read({ ...input, schemaVersion: 29 })), [
        { dimension: 'source', reason: 'unknown_format_version', records: 1, formatVersion: '29' },
      ]);
      assert.deepEqual(kindsOf(read({ ...input, extra: true })), ['gap']);
      assert.equal(gapsOf(read('{'))[0]!.reason, 'invalid_record');
      const again = eventsOf(
        readTelemetryRecord(source, recordOf(input), {
          ...telemetry,
          context,
          observedAt: '2031-01-01T00:00:00Z',
        }),
      );
      assert.equal(again[0]!.eventId, event!.eventId);
    },
  );
}

test('a verdict preserves the reviewed pair, assignment, used profile and job result only', () => {
  const review = fixtureObject('verdict-v1.json');
  const read = () =>
    readTelemetryRecord(verdictSource, recordOf(review), {
      ...bound,
      context: { delivery, role: 'review' },
    });
  const [event] = eventsOf(read());
  assert.equal(event!.occurredAt, null);
  assert.deepEqual(event!.payload, {
    status: 'finished',
    operation: 'review',
    result: review.job.result,
    record: governanceRecordDigest(parseGovernanceRecord(JSON.stringify(review), 'verdict')),
    binding: {
      repository: sha('repository\ntoy-org/toy-repo'),
      pullRequest: 7,
      base: review.binding.base,
      head: review.binding.head,
    },
    round: 2,
    profile: review.profile.used,
    roleState: null,
    verdict: 'approve',
    findings: { blocker: 0, major: 0, minor: 2 },
  });
  assert.ok(!read()[0]!.includes(review.job.id));
  review.profile.used.model = 'path/to/private';
  assert.deepEqual(kindsOf(read()), ['gap']);
});

test('role domain states do not manufacture approvals or findings', () => {
  const role = fixtureObject('role-result-v1.json');
  for (const state of ['owner_needed', 'finished', 'blocked']) {
    role.state = state;
    const [event] = eventsOf(
      readTelemetryRecord(roleResultSource, recordOf(role), {
        ...bound,
        context: { delivery, role: 'qa-look' },
      }),
    );
    assert.ok(event?.kind === 'review_outcome' && event.schemaVersion === 2);
    assert.deepEqual(
      [
        event.payload.roleState,
        event.payload.status,
        event.payload.operation,
        event.payload.round,
        event.payload.verdict,
        event.payload.findings,
      ],
      [state, 'finished', 'qa', 1, null, null],
    );
  }
});

test('the two public decisions retain distinct identities, ordered reasons and queue attempts', () => {
  const local = eventsOf(readTelemetryRecord(localGateSource, paired, bound));
  const read = (body: object) => eventsOf(readTelemetryRecord(queue, recordOf(body), queued));
  const remote = read(wrapper);
  for (const [events, origin] of [
    [local, 'local'],
    [remote, 'queue'],
  ] as const) {
    const [parent, ...reasons] = events;
    assert.ok(parent?.kind === 'gate_decision');
    assert.deepEqual(
      [
        parent.payload.origin,
        parent.payload.digest,
        parent.payload.decision,
        parent.payload.effectLevel,
        parent.payload.reasonCount,
      ],
      [origin, digest, 'would-block', 'observing', 2],
    );
    assert.deepEqual(
      reasons.map((event) => event.payload),
      decision.reasons.map((reason: object, index: number) => ({
        ...reason,
        position: index + 1,
        decisionId: parent.eventId,
      })),
    );
    assert.ok(!JSON.stringify(events).includes(wrapper.repository));
    assert.ok(!JSON.stringify(events).includes(String(wrapper.run.id)));
  }
  const rerun = read({ ...wrapper, run: { ...wrapper.run, attempt: 2 } });
  assert.equal(new Set([...local, ...remote, ...rerun].map((event) => event.eventId)).size, 9);
  const unknown = structuredClone(decision);
  unknown.reasons[0].code = 'new_code';
  assert.deepEqual(kindsOf(readTelemetryRecord(localGateSource, recordOf(unknown), bound)), [
    'gate_decision',
    'gap',
    'gate_reason',
  ]);
});

test('the unnumbered queue format refuses an explicit version, ambiguous entry, void or changed subject', () => {
  const read = (body: object | string, pair = paired) =>
    readTelemetryRecord(queueGateSourceFor(pair), recordOf(body), queued);
  for (const change of [
    { schemaVersion: 1 },
    { group: 'x' },
    { head: wrapper.base },
    { base: wrapper.head },
    { pullRequest: 42 },
    { outcome: 'void' },
    { tree: { ...wrapper.tree, group: wrapper.base } },
    { entry: { ...wrapper.entry, last: null } },
    { decision: { ...wrapper.decision, digest: '0'.repeat(64) } },
    { decision: { ...wrapper.decision, reasons: [] } },
    {
      entry: {
        ...wrapper.entry,
        last: { outcome: 'current', entry: { ...wrapper.entry.last.entry, entry: 'another' } },
      },
    },
  ])
    assert.deepEqual(kindsOf(read({ ...wrapper, ...change })), ['gap']);
  const rounded = JSON.stringify(wrapper).replace('48809174327', '48809174327.0000000000001');
  assert.deepEqual(kindsOf(read(rounded)), ['gap']);
  assert.equal(
    gapsOf(read(wrapper, recordOf({ ...decision, schemaVersion: 2 })))[0]!.reason,
    'unknown_format_version',
  );
});

test('a landing without repository or representable base still gives the measured commit', () => {
  const merge = fixtureObject('merge-212.json');
  const [event] = eventsOf(
    readTelemetryRecord(
      gitMergeSource,
      recordOf({ ...merge, repository: null, base: '1'.repeat(64) }),
      bound,
    ),
  );
  assert.ok(event?.kind === 'merge' && event.schemaVersion === 2);
  assert.deepEqual(
    [event.payload.repository, event.payload.base, event.payload.commit, event.occurredAt],
    [null, null, merge.commit, merge.mergedAt],
  );
});

const green = fixtureObject('green-record-v1.json');
const fresh = fixtureObject('step-record-v1.json');
const verification = fixtureObject('verify-result-v1.json');
Object.assign(verification, {
  run: sha(green.run),
  candidate: green.binding.head,
  base: green.binding.base,
  tree: green.binding.tree,
  counts: { obligations: 1, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 0, cases: 12 },
});
verification.plan.basePlan = green.binding.basePlan;
const verified = { ...telemetry, context: { delivery: green.binding.package } };
const outcome = recordOf(verification);
test('a verification step compares by tree, contract, environment and step across commits', () => {
  function key(change: Record<string, string> = {}, step = green.steps[0].step) {
    const binding = { ...green.binding, ...change };
    const result = {
      ...verification,
      candidate: binding.head,
      base: binding.base,
      tree: binding.tree,
    };
    const proof = { ...green, binding, steps: [{ ...green.steps[0], step }] };
    const plan = greenStepPlan(recordOf(result), recordOf(proof), verified);
    assert.deepEqual(plan.gaps, []);
    return plan.steps[0]!.key;
  }
  const original = key();
  assert.equal(key({ head: 'f'.repeat(40) }), original);
  assert.equal(key({ head: 'e'.repeat(40), base: 'd'.repeat(40) }), original);
  assert.equal(key({ base: 'd'.repeat(40) }), original);
  assert.notEqual(key({ tree: 'd'.repeat(40) }), original);
  assert.notEqual(key({ profile: sha('profile') }), original);
  assert.notEqual(key({ contract: sha('contract') }), original);
  assert.notEqual(key({}, sha('other step')), original);
});
const steps = (step: object | null, proof = green, result = outcome) => {
  const evidence = new Map(step ? [[proof.steps[0].record, recordOf(step)]] : []);
  return readGreenSteps(result, recordOf(proof), evidence, verified);
};

test('a fresh and a reused step link to the one existing verify outcome', () => {
  const [event] = eventsOf(readTelemetryRecord(verifyResultSource, outcome, verified));
  assert.ok(event?.kind === 'verification_outcome');
  for (const origin of ['fresh', 'reused']) {
    const step =
      origin === 'fresh'
        ? fresh
        : {
            ...fresh,
            origin,
            receipt: null,
            original: {
              record: 'a'.repeat(64),
              run: 'c'.repeat(32),
              head: '1'.repeat(40),
              base: '2'.repeat(40),
              tree: '3'.repeat(40),
            },
          };
    const digest = sha(JSON.stringify(step));
    const lines = steps(step, { ...green, steps: [{ step: step.step, record: digest }] });
    assert.deepEqual(kindsOf(lines), ['verification_step']);
    const [fact] = eventsOf(lines);
    assert.deepEqual(fact!.payload, {
      run: event.payload.run,
      candidate: event.payload.candidate,
      step: fresh.step,
      record: digest,
      class: 'test',
      attempt: 1,
      origin,
      outcome: 'passed',
      original: step.original?.record ?? null,
    });
    assert.equal(fact!.occurredAt, step.receipt?.endedAt ?? null);
    assert.ok(!lines[0]!.includes(green.run));
  }
});

test('unknown or damaged evidence stays a gap, independently of the measured outcome', () => {
  assert.equal(gapsOf(steps(null))[0]!.reason, 'missing_source');
  for (const change of [
    { approval: '0'.repeat(64) },
    { run: 'f'.repeat(32) },
    { mode: 'observing' },
    { binding: { ...green.binding, head: green.binding.base } },
    { steps: [{ ...green.steps[0], step: 'f'.repeat(64) }] },
  ]) {
    assert.deepEqual(kindsOf(steps(fresh, { ...green, ...change })), ['gap']);
  }
  assert.deepEqual(kindsOf(steps({ ...fresh, attempt: 2 })), ['gap']);
  assert.equal(
    gapsOf(steps(fresh, { ...green, schemaVersion: 4 }))[0]!.reason,
    'unknown_format_version',
  );
  assert.equal(gapsOf(steps({ ...fresh, schemaVersion: 4 }))[0]!.reason, 'unknown_format_version');
  assert.deepEqual(kindsOf(readTelemetryRecord(verifyResultSource, outcome, verified)), [
    'verification_outcome',
  ]);
});

test('a failed attempt needs the run itself and cannot be a step of a green result', () => {
  const failed = { ...fresh, outcome: 'failed', receipt: { ...fresh.receipt, exit: 1 } };
  const red = {
    ...verification,
    verdict: 'failed',
    reason: 'red_evidence',
    gateValid: false,
    counts: { ...verification.counts, failed: 1, passed: 0 },
  };
  const source = attemptSourceFor(recordOf(red));
  const read = (step: object) => readTelemetryRecord(source, recordOf(step), verified);
  assert.deepEqual(kindsOf(read(failed)), ['verification_step']);
  assert.deepEqual(kindsOf(read({ ...failed, run: 'f'.repeat(32) })), ['gap']);
  assert.deepEqual(
    kindsOf(
      steps(failed, {
        ...green,
        steps: [{ step: fresh.step, record: sha(JSON.stringify(failed)) }],
      }),
    ),
    ['gap'],
  );
});

test('an adapter failure leaves its sibling and the caller outcome intact', () => {
  const broken: VersionedTelemetrySource = {
    ...localGateSource,
    decode() {
      throw new Error('not journaled');
    },
  };
  const before = readTelemetryRecord(verifyResultSource, outcome, verified);
  assert.deepEqual(kindsOf(readTelemetryRecord(broken, paired, bound)), ['gap']);
  assert.deepEqual(readTelemetryRecord(verifyResultSource, outcome, verified), before);
});
