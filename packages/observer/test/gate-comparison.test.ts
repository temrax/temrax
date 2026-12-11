import assert from 'node:assert/strict';
import test from 'node:test';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { compareGateDecisions, journalLines } from '../src/index.ts';
import { sha256 } from './support/events.ts';

const delivery = 'TOY.5';
const time = '2030-01-01T00:00:00Z';
const repository = 'toy-org/toy-repo';
const subject = {
  repository: sha256('repository\n' + repository),
  pullRequest: 5,
  base: '1'.repeat(40),
  head: '2'.repeat(40),
  tree: '3'.repeat(40),
};
const commit = '4'.repeat(40);
const { head, ...landed } = subject;
const common = { schemaVersion: 2, stream: 'operational', observedAt: time, occurredAt: null };
const merge = {
  ...common,
  kind: 'merge',
  eventId: sha256('landing'),
  occurredAt: time,
  source: { adapter: 'git-merge', adapterVersion: 1, formatVersion: 'git-1', clientVersion: null },
  context: { delivery },
  payload: { ...landed, commit, delivery },
};

function side(
  origin: 'local' | 'queue',
  codes = ['assignment_missing', 'verify_missing'],
  attempt = 1,
) {
  const queue = origin === 'queue';
  const reasons = codes.map((code) => ({ code, role: null, surface: null, record: null }));
  const decision = codes.length ? 'would-block' : 'would-merge';
  const record = parseGovernanceRecord(
    JSON.stringify({
      schemaVersion: 1,
      kind: 'gate-decision',
      effectLevel: 'observing',
      decision,
      subject: { ...subject, repository },
      reasons,
      inputs: {
        contract: sha256('contract'),
        configuration: sha256('configuration'),
        diff: sha256('diff'),
        verify: sha256('verify'),
        verdicts: [],
        results: [],
        acceptances: [],
      },
      required: { assignments: [], acceptances: [] },
      disclosures: ['observing-no-merge-guarantee'],
    }),
    'gate-decision',
  );
  const digest = governanceRecordDigest(record);
  const decisionId = sha256([origin, attempt, digest].join('\n'));
  const envelope = {
    ...common,
    source: {
      adapter: 'gate-' + origin,
      adapterVersion: 1,
      formatVersion: queue ? 'queue-run-1' : '1',
      clientVersion: null,
    },
    context: queue
      ? { delivery, run: sha256('queue-run\n' + subject.repository + '\n27') }
      : { delivery },
  };
  const parent = {
    ...envelope,
    eventId: decisionId,
    kind: 'gate_decision',
    payload: {
      origin,
      subject,
      group: queue ? commit : null,
      attempt: queue ? attempt : null,
      digest,
      effectLevel: 'observing',
      decision,
      reasonCount: reasons.length,
    },
  };
  const children = reasons.map((reason, index) => ({
    ...envelope,
    eventId: sha256(decisionId + '\n' + index),
    kind: 'gate_reason',
    payload: { decisionId, position: index + 1, ...reason },
  }));
  return { parent, children, events: [parent, ...children] };
}

const local = side('local');
const queue = side('queue');

function replay(events: readonly object[]) {
  const { lines, refused } = journalLines(
    null,
    events.map((event) => readObserverEvent(JSON.stringify(event))),
    time,
    false,
  );
  assert.equal(refused, 0);
  return compareGateDecisions(lines, 'operational', delivery);
}

test('journal alone: canonical digests distinguish two blocks with different reason sets', () => {
  assert.equal(replay([merge, ...local.events, ...queue.events]), 'equal');
  const changed = side('queue', ['acceptance_missing', 'verify_missing']);
  assert.notEqual(changed.parent.payload.digest, local.parent.payload.digest);
  assert.equal(replay([merge, ...local.events, ...changed.events]), 'different');
  assert.equal(replay([merge, ...side('queue', []).events, ...side('local', []).events]), 'equal');
  assert.equal(replay([merge, ...queue.events]), 'unknown');
  assert.equal(replay([merge, ...local.events]), 'unknown');
  assert.equal(replay([...local.events, ...queue.events]), 'unknown');
});

test('deduplication and reruns are independent of order, conflicting evidence stays unknown', () => {
  const all = [merge, ...local.events, ...queue.events];
  const same = side('queue', undefined, 2);
  const conflict = side('queue', ['contract_unknown'], 3);
  assert.equal(replay([...all, ...all, ...same.events].reverse()), 'equal');
  assert.equal(replay([...all, ...conflict.events]), 'unknown');
  assert.equal(replay([...conflict.events, ...all]), 'unknown');
  assert.equal(
    replay([
      ...all,
      { ...queue.parent, payload: { ...queue.parent.payload, digest: sha256('other') } },
    ]),
    'unknown',
  );
  assert.equal(
    replay([
      ...all,
      { ...merge, eventId: sha256('another'), payload: { ...merge.payload, commit: head } },
    ]),
    'unknown',
  );
});

test('a missing or mismatched subject, queue run, stream or child leaves no pair', () => {
  const { parent, children } = queue;
  const [first, second] = children;
  const changed = (fields: object) => ({ ...parent, payload: { ...parent.payload, ...fields } });
  const reason = (fields: object) => ({ ...first, payload: { ...first!.payload, ...fields } });
  for (const broken of [
    [parent, first!],
    [parent, ...children, { ...first, eventId: sha256('extra') }],
    [parent, first!, { ...second, context: { delivery, run: sha256('other') } }],
    [parent, first!, { ...second, stream: 'evaluation' }],
    [parent, first!, { ...second, context: local.parent.context, source: local.parent.source }],
    [parent, reason({ position: 2 }), second!],
    [parent, reason({ code: 'verify_missing' }), second!],
    [parent, reason({ code: 'verify_stale' }), second!],
    // Even an ordered list cannot contradict the other side under the same digest.
    [parent, reason({ code: 'acceptance_missing' }), second!],
    [changed({ group: head }), ...children],
    [changed({ subject: { ...subject, head: commit } }), ...children],
    [changed({ subject: { ...subject, base: commit } }), ...children],
    [changed({ subject: { ...subject, tree: commit } }), ...children],
    [changed({ subject: { ...subject, pullRequest: 6 } }), ...children],
    [changed({ subject: { ...subject, repository: sha256('another') } }), ...children],
  ])
    assert.equal(replay([merge, ...local.events, ...broken]), 'unknown');
});
