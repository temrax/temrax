// Eligibility again after the job, against the profile the router's switch chain ended at.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Switch } from '@temrax/router';
import { assignReview, checkUsedProfile } from '../src/index.ts';
import type { Assigned, BlockCode, UsedProfile } from '../src/index.ts';
import { configOf, inputOf, profiles } from './support/world.ts';

function assignedFor(list: readonly string[], familyMode?: 'single-family'): Assigned {
  const result = assignReview(
    inputOf(),
    configOf({ assignments: { review: list }, policies: { review: 'other-family' }, familyMode }),
  );
  assert.equal(result.status, 'assigned', JSON.stringify(result));
  return result;
}

const modelSwitch = (from: string, to: string): Switch => ({
  kind: 'model',
  reason: 'unavailable',
  from: { profile: from, billing: 'api' },
  to: { profile: to, billing: 'api' },
});
const billingSwitch = (profile: string): Switch => ({
  kind: 'billing',
  reason: 'credit_exhausted',
  from: { profile, billing: 'api' },
  to: { profile, billing: 'subscription' },
});

function assertBlocked(result: UsedProfile, code: BlockCode): void {
  assert.equal(result.status, 'blocked', JSON.stringify(result));
  assert.equal(result.reason.code, code);
}

test('a fallback to an ineligible profile blocks; one to an eligible profile passes', () => {
  // The caller passed the unfiltered list to the router: its fallback is an author's family.
  assertBlocked(
    checkUsedProfile(assignedFor(['sol']), {
      requested: 'sol',
      switches: [modelSwitch('sol', 'opus')],
    }),
    'fallback_ineligible',
  );
  const used = checkUsedProfile(assignedFor(['sol', 'astra']), {
    requested: 'sol',
    switches: [modelSwitch('sol', 'astra')],
  });
  assert.deepEqual(used, {
    status: 'eligible',
    used: { ...profiles.astra },
    disclosure: null,
  });
});

test('a billing switch keeps the profile; one that changes it breaks the chain', () => {
  const assigned = assignedFor(['sol', 'astra']);
  assert.equal(
    checkUsedProfile(assigned, { requested: 'sol', switches: [billingSwitch('sol')] }).status,
    'eligible',
  );
  assertBlocked(
    checkUsedProfile(assigned, {
      requested: 'sol',
      switches: [{ ...billingSwitch('sol'), to: { profile: 'astra', billing: 'subscription' } }],
    }),
    'switch_chain_invalid',
  );
});

test('a chain that does not start at the requested profile or skips a link is invalid', () => {
  const assigned = assignedFor(['sol', 'astra', 'sol-high']);
  assertBlocked(
    checkUsedProfile(assigned, { requested: 'sol', switches: [modelSwitch('astra', 'sol-high')] }),
    'switch_chain_invalid',
  );
  assertBlocked(
    checkUsedProfile(assigned, {
      requested: 'sol',
      switches: [billingSwitch('sol'), modelSwitch('sol', 'astra')],
    }),
    'switch_chain_invalid',
  );
  assert.equal(
    checkUsedProfile(assigned, {
      requested: 'sol',
      switches: [
        billingSwitch('sol'),
        { ...modelSwitch('sol', 'astra'), from: { profile: 'sol', billing: 'subscription' } },
      ],
    }).status,
    'eligible',
  );
});

test('a switch outside the router form, a hole or a chain without a list is invalid, never a throw', () => {
  const assigned = assignedFor(['sol', 'astra']);
  const holed: Switch[] = [modelSwitch('sol', 'astra')];
  holed.length = 2;
  for (const switches of [
    holed,
    [null as unknown as Switch],
    [{ ...modelSwitch('sol', 'astra'), to: undefined as unknown as Switch['to'] }],
    [{ ...modelSwitch('sol', 'astra'), kind: 'retry' as Switch['kind'] }],
    'none' as unknown as Switch[],
    // Read by index: an iterator that hides the element, or one that is no function.
    Object.defineProperty([null as unknown as Switch], Symbol.iterator, { value: function* () {} }),
    Object.defineProperty([null as unknown as Switch], Symbol.iterator, { value: 1 }),
    // Longer than the verdict record holds.
    Array.from({ length: 65 }, () => billingSwitch('sol')),
  ])
    assertBlocked(
      checkUsedProfile(assigned, { requested: 'sol', switches }),
      'switch_chain_invalid',
    );
});

test('a requested profile outside the eligible list blocks', () => {
  assertBlocked(
    checkUsedProfile(assignedFor(['sol']), { requested: 'opus', switches: [] }),
    'requested_ineligible',
  );
});

test('a used same-family profile keeps its single-family mark', () => {
  const used = checkUsedProfile(assignedFor(['sol', 'fable'], 'single-family'), {
    requested: 'sol',
    switches: [{ ...modelSwitch('sol', 'fable') }],
  });
  // Another provider is a call of its own at the router; here only the chain's end counts.
  assert.equal(used.status, 'eligible');
  assert.equal(used.status === 'eligible' && used.disclosure, 'same-family-review');
});
