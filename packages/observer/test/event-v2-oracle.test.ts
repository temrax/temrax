// Decision table from the version 2 note. No schema, adapter, event builder or reader supplies
// a case or an expectation. Feed the raw lines to the collector, before its first validation.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import { readInboxEvent } from '../src/collector.ts';
import { readJournal } from '../src/index.ts';
import { observation, world } from './support/world.ts';

const time = '2030-01-01T00:00:00Z';
const digest = 'a'.repeat(64);
const commit = 'b'.repeat(40);
const delivery = 'TOY.5';
const binding = { repository: digest, pullRequest: 6, base: commit, head: 'c'.repeat(40) };
const router = { client: 'router' };
const verify = { delivery, client: 'verify' };
const usage = {
  provider: 'example',
  model: 'example-a',
  billing: null,
  effort: 'high',
  tokens: { input: 104, output: 1, reasoning: null, cachedInput: 0, cacheWrite: 4 },
  contextWindow: null,
  contextTokens: null,
  cacheWriteTiers: null,
};
const review = {
  operation: 'review',
  status: 'finished',
  verdict: 'approve',
  findings: { blocker: 0, major: 0, minor: 1 },
  result: digest,
  record: null,
  binding: null,
  round: null,
  profile: null,
  roleState: null,
};
const verdict = {
  ...review,
  record: digest,
  binding,
  round: 1,
  profile: { id: 'lead', provider: 'example', family: 'test', model: 'example-a', effort: 'low' },
};
const outcome = {
  run: digest,
  candidate: commit,
  status: 'passed',
  complete: true,
  gateValid: null,
  mode: 'observing',
  base: commit,
  tree: commit,
};
const step = {
  run: digest,
  candidate: commit,
  step: digest,
  record: digest,
  class: 'test',
  attempt: 1,
  origin: 'reused',
  original: digest,
  outcome: 'passed',
};
const gate = {
  origin: 'queue',
  subject: { ...binding, tree: commit },
  group: commit,
  attempt: 1,
  digest,
  effectLevel: 'observing',
  decision: 'would-block',
  reasonCount: 1,
};
const reason = {
  decisionId: digest,
  position: 1,
  code: 'verify_missing',
  role: null,
  surface: null,
  record: null,
};
const landing = {
  delivery,
  commit,
  repository: digest,
  pullRequest: 6,
  base: commit,
  tree: commit,
};
const probe = {
  result: digest,
  position: 2,
  step: 'probe_outcome',
  billing: 'api',
  channel: 'example',
  passed: true,
  outcome: null,
  qualification: 'remembered',
};
const change = {
  result: digest,
  position: 1,
  step: 'billing_switch',
  from: 'api',
  to: 'subscription',
  reason: 'credit_exhausted',
};

function line(
  kind: string,
  adapter: string,
  context: object,
  payload: object,
  occurredAt: string | null = null,
  formatVersion = '1',
) {
  return {
    schemaVersion: 2,
    kind,
    occurredAt,
    observedAt: time,
    stream: 'operational',
    source: { adapter, adapterVersion: 1, formatVersion, clientVersion: null },
    context,
    payload,
  };
}

const request = line('usage', 'router-result', router, usage);
const transcript = line(
  'usage',
  'claude-transcript',
  { client: 'claude-code', session: digest },
  { ...usage, contextTokens: 104, cacheWriteTiers: { fiveMinutes: 3, oneHour: 1 } },
  time,
  'structure-1',
);
const gap = line('gap', 'router-result', router, {
  dimension: 'usage',
  reason: 'missing_usage',
  records: 1,
});
const job = (payload: object) => line('review_outcome', 'router-result', router, payload);
const assigned = line('review_outcome', 'review-verdict', { delivery, role: 'review' }, verdict);
const checked = line('verification_outcome', 'verify-result', verify, outcome, time);
const receipt = line('verification_step', 'verify-step', verify, step);
const queue = line(
  'gate_decision',
  'gate-queue',
  { delivery, run: digest },
  gate,
  null,
  'queue-run-1',
);
const child = line('gate_reason', 'gate-local', { delivery }, reason);
const merge = line('merge', 'git-merge', { delivery }, landing, time, 'git-1');
const route = (payload: object) =>
  line('router_step', 'router-job-record', router, payload, null, '2');

const table: readonly [string, object, 'read' | 'invalid_record' | 'unknown_format_version'][] = [
  ['usage', request, 'read'],
  ['message with tier split', transcript, 'read'],
  [
    'wrong split',
    {
      ...transcript,
      payload: { ...transcript.payload, cacheWriteTiers: { fiveMinutes: 2, oneHour: 1 } },
    },
    'invalid_record',
  ],
  [
    'unlisted token',
    { ...request, payload: { ...usage, tokens: { ...usage.tokens, other: 1 } } },
    'invalid_record',
  ],
  ['finished review', job(review), 'read'],
  ['blocked with verdict', job({ ...review, status: 'blocked' }), 'invalid_record'],
  [
    'blocked without findings',
    job({ ...review, status: 'blocked', verdict: null, findings: null }),
    'read',
  ],
  ['finished without findings', job({ ...review, findings: null }), 'invalid_record'],
  ['verdict', assigned, 'read'],
  ['missing round', { ...assigned, payload: { ...verdict, round: undefined } }, 'invalid_record'],
  [
    'extra profile member',
    { ...assigned, payload: { ...verdict, profile: { ...verdict.profile, text: 'extra' } } },
    'invalid_record',
  ],
  ['observing', checked, 'read'],
  ['preserved gate', { ...checked, payload: { ...outcome, gateValid: true, mode: null } }, 'read'],
  [
    'live without gate or mode',
    { ...checked, payload: { ...outcome, mode: null } },
    'invalid_record',
  ],
  [
    'binding gate in observation',
    { ...checked, payload: { ...outcome, gateValid: true } },
    'invalid_record',
  ],
  ['live without base', { ...checked, payload: { ...outcome, base: null } }, 'invalid_record'],
  ['reused', receipt, 'read'],
  ['failed reuse', { ...receipt, payload: { ...step, outcome: 'failed' } }, 'invalid_record'],
  ['third attempt', { ...receipt, payload: { ...step, attempt: 3 } }, 'invalid_record'],
  ['queue', queue, 'read'],
  [
    'extra subject field',
    { ...queue, payload: { ...gate, subject: { ...gate.subject, other: 0 } } },
    'invalid_record',
  ],
  ['queue without run', { ...queue, context: { delivery } }, 'invalid_record'],
  ['block without reasons', { ...queue, payload: { ...gate, reasonCount: 0 } }, 'invalid_record'],
  ['reason', child, 'read'],
  ['unlisted code', { ...child, payload: { ...reason, code: 'other' } }, 'invalid_record'],
  ['local run', { ...child, context: { delivery, run: digest } }, 'invalid_record'],
  ['landing', merge, 'read'],
  ['conflicting delivery', { ...merge, context: { delivery: 'TOY.6' } }, 'invalid_record'],
  ['missing tree', { ...merge, payload: { ...landing, tree: undefined } }, 'invalid_record'],
  ['remembered probe', route(probe), 'read'],
  [
    'successful probe with failure',
    route({ ...probe, outcome: 'credit_exhausted' }),
    'invalid_record',
  ],
  ['billing switch', route(change), 'read'],
  ['unknown switch reason', route({ ...change, reason: 'other' }), 'invalid_record'],
  ['extra member', { ...request, extra: 1 }, 'invalid_record'],
  ['extra context member', { ...request, context: { ...router, extra: 1 } }, 'invalid_record'],
  [
    'extra source member',
    { ...request, source: { ...request.source, extra: 1 } },
    'invalid_record',
  ],
  ['usage gap', gap, 'read'],
  ['extra gap source member', { ...gap, source: { ...gap.source, extra: 1 } }, 'invalid_record'],
  [
    'missing client version',
    { ...request, source: { ...request.source, clientVersion: undefined } },
    'invalid_record',
  ],
  ['future version', { ...request, schemaVersion: 3 }, 'unknown_format_version'],
];

test('a valid version 2 line is an unknown-format gap at the version 1 inbox reader', () => {
  const text = JSON.stringify({ ...request, eventId: digest });
  assert.equal(readInboxEvent(text, parseObserverEvent), 'unknown_format_version');
  assert.deepEqual(readInboxEvent(text), JSON.parse(text));
});

test('independent version 2 decisions at the raw inbox, including the gap classes', async (t) => {
  const observer = observation(world(t, { repository: false }));
  mkdirSync(observer.inbox(), { recursive: true });
  const lines = table.map(([, value], index) =>
    JSON.stringify({
      ...value,
      eventId: index.toString(16).padStart(64, '0'),
    }),
  );
  for (const [index, text] of lines.entries()) {
    const name = String(index).padStart(16, '0') + '-1-000001-0123456789abcdef.json';
    writeFileSync(join(observer.inbox(), name), text + '\n');
  }
  const result = await observer.collect();
  assert.equal(result.pending, 1);
  const { entries } = await readJournal(observer.destination);
  assert.equal(entries.length, table.length);
  for (const [index, [label, , expected]] of table.entries()) {
    const { event } = entries[index]!;
    if (expected === 'read') assert.deepEqual(event, JSON.parse(lines[index]!), label);
    else {
      assert.equal(event.kind, 'gap', label);
      assert.deepEqual(event.payload, { dimension: 'source', reason: expected, records: 1 }, label);
    }
  }
});
