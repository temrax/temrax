import assert from 'node:assert/strict';
import test from 'node:test';
import type { ObserverEvent } from '@temrax/schema/observer-event';
import {
  defaultPredicate,
  mergedWithRouterApprovalPredicate,
  predicateById,
  type DeliveryFacts,
} from '../src/index.ts';
import { event, sha256 } from './support/events.ts';

// Hand-classified examples (REQ-OBS-004). Delivery TOY.1 merged at 10:00; every time is invented.
const facts: DeliveryFacts = {
  delivery: 'TOY.1',
  merges: [
    {
      delivery: 'TOY.1',
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      mergedAt: '2026-01-02T10:00:00.000Z',
      pullRequest: 11,
    },
  ],
};
const unmerged: DeliveryFacts = { delivery: 'TOY.1', merges: [] };
const own = { delivery: 'TOY.1' };

const verification = (
  at: string | null,
  status: 'passed' | 'failed' | 'blocked' = 'passed',
  extra: { complete?: boolean; gateValid?: boolean | null; delivery?: string } = {},
) =>
  event(
    'verification_outcome',
    {
      run: sha256(`toy-run-${at}-${status}`),
      status,
      complete: extra.complete ?? true,
      gateValid: extra.gateValid === undefined ? true : extra.gateValid,
      candidate: 'c'.repeat(40),
    },
    { adapter: 'verify-result', at, context: { delivery: extra.delivery ?? 'TOY.1' } },
  );

type Verdict = 'approve' | 'request_changes';
const review = (
  verdict: Verdict | 'blocked',
  at: string | null,
  extra: {
    role?: string;
    operation?: 'review' | 'qa' | 'role';
    adapter?: string;
    delivery?: string;
    major?: number;
    blocker?: number;
  } = {},
) =>
  event(
    'review_outcome',
    verdict === 'blocked'
      ? {
          operation: extra.operation ?? 'review',
          status: 'blocked',
          verdict: null,
          findings: null,
          result: sha256(`toy-${at}`),
        }
      : (extra.operation ?? 'review') === 'review'
        ? {
            operation: 'review',
            status: 'finished',
            verdict,
            findings: { blocker: extra.blocker ?? 0, major: extra.major ?? 0, minor: 1 },
            result: sha256(`toy-${at}-${verdict}`),
          }
        : {
            operation: extra.operation as 'qa' | 'role',
            status: 'finished',
            verdict: null,
            findings: null,
            result: sha256(`toy-${at}`),
          },
    {
      adapter: extra.adapter ?? 'router-result',
      at,
      context: {
        delivery: extra.delivery ?? 'TOY.1',
        ...(extra.role === undefined
          ? { role: 'code' }
          : extra.role === ''
            ? {}
            : { role: extra.role }),
      },
    },
  );

const green = verification('2026-01-02T09:00:00Z');
const approved = review('approve', '2026-01-02T09:30:00Z');
const judge = (events: readonly ObserverEvent[], with_: DeliveryFacts = facts) =>
  defaultPredicate.judge(with_, events);

test('default: checked with a merge, a last green verification with a valid gate and a last approval per assignment', () => {
  assert.deepEqual(judge([green, approved]), { checked: true, reasons: [] });
  // A review after the merge still counts (the record may arrive later); a verification must not.
  assert.equal(judge([green, review('approve', '2026-01-02T11:00:00Z')]).checked, true);
});

test('default: each missing part is named', () => {
  const cases: [string, readonly ObserverEvent[], DeliveryFacts, readonly string[]][] = [
    ['no merge', [green, approved], unmerged, ['merge_unknown']],
    [
      'verification only after the merge',
      [verification('2026-01-02T11:00:00Z'), approved],
      facts,
      ['verification_missing'],
    ],
    ['verification without time', [verification(null), approved], facts, ['verification_missing']],
    [
      'verification of another delivery',
      [verification('2026-01-02T09:00:00Z', 'passed', { delivery: 'TOY.2' }), approved],
      facts,
      ['verification_missing'],
    ],
    [
      'last verification red',
      [green, verification('2026-01-02T09:30:00Z', 'failed'), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green without a valid gate',
      [verification('2026-01-02T09:00:00Z', 'passed', { gateValid: null }), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green but incomplete',
      [verification('2026-01-02T09:00:00Z', 'passed', { complete: false }), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green and red at the same last time',
      [green, verification('2026-01-02T09:00:00Z', 'failed'), approved],
      facts,
      ['verification_order_unknown'],
    ],
    ['no review', [green], facts, ['review_missing']],
    [
      'only QA and role calls',
      [
        green,
        review('approve', '2026-01-02T09:30:00Z', { operation: 'qa' }),
        review('approve', '2026-01-02T09:31:00Z', { operation: 'role' }),
      ],
      facts,
      ['review_missing'],
    ],
    [
      'approval then request for changes',
      [green, approved, review('request_changes', '2026-01-02T09:45:00Z')],
      facts,
      ['review_not_approved'],
    ],
    [
      'a blocked last review',
      [green, approved, review('blocked', '2026-01-02T09:45:00Z')],
      facts,
      ['review_not_approved'],
    ],
    [
      'a second assignment not approved',
      [green, approved, review('request_changes', '2026-01-02T09:30:00Z', { role: 'image' })],
      facts,
      ['review_not_approved'],
    ],
    [
      'outcomes without time that disagree',
      [green, review('request_changes', null), review('approve', null)],
      facts,
      ['review_order_unknown'],
    ],
    [
      'an approval that leaves a major finding open',
      [green, review('approve', '2026-01-02T09:30:00Z', { major: 1 })],
      facts,
      ['review_not_approved'],
    ],
    [
      'an approval that leaves a blocker open',
      [green, review('approve', '2026-01-02T09:30:00Z', { blocker: 1 })],
      facts,
      ['review_not_approved'],
    ],
    [
      'a red verification without time beside a timed green one',
      [green, verification(null, 'failed'), approved],
      facts,
      ['verification_order_unknown'],
    ],
  ];
  for (const [name, events, delivery, reasons] of cases)
    assert.deepEqual(judge(events, delivery), { checked: false, reasons }, name);
});

test('default: request for changes, then approval; outcomes without time that all approve', () => {
  assert.equal(
    judge([green, review('request_changes', '2026-01-02T09:00:00Z'), approved]).checked,
    true,
  );
  assert.equal(
    judge([green, review('approve', null), review('approve', null, { role: '' })]).checked,
    true,
  );
});

test('interim: merged and one valid approval of the router bound to the delivery', () => {
  const interim = (events: readonly ObserverEvent[], with_: DeliveryFacts = facts) =>
    mergedWithRouterApprovalPredicate.judge(with_, events);
  // No verification or gate is needed; times are not needed either.
  assert.deepEqual(interim([review('request_changes', null), review('approve', null)]), {
    checked: true,
    reasons: [],
  });
  const missing = { checked: false, reasons: ['pinned_approval_missing'] };
  assert.deepEqual(interim([review('request_changes', null)]), missing);
  assert.deepEqual(interim([review('approve', null, { adapter: 'toy-adapter' })]), missing);
  assert.deepEqual(interim([review('approve', null, { delivery: 'TOY.2' })]), missing);
  assert.deepEqual(interim([review('approve', null, { major: 1 })]), missing);
  assert.deepEqual(interim([review('approve', null, { operation: 'qa' })]), missing);
  assert.deepEqual(interim([review('blocked', null)]), missing);
  assert.deepEqual(interim([review('approve', null)], unmerged), {
    checked: false,
    reasons: ['merge_unknown'],
  });
});

test('a configuration names its predicate by id', () => {
  assert.equal(predicateById('default'), defaultPredicate);
  assert.equal(predicateById('merged-router-approval'), mergedWithRouterApprovalPredicate);
  assert.equal(predicateById('toString'), null);
  assert.equal(predicateById(1 as unknown as string), null);
});
