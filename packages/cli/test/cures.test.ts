import assert from 'node:assert/strict';
import test from 'node:test';
import { cures, deliveryMergedMessage, mayNeedEnvironment } from '../src/cures.ts';

test('V1.127 Part A: deliveryMergedMessage formats plural, singular, skipped, and fallback counts', () => {
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 5, skipped: 0 },
      head: '6c09133abcdef0123456789abcdef0123456789a',
      pullRequest: 1,
      branch: 'main',
    }),
    'All 5 tests passed on commit 6c09133. Pull request #1 is merged into main.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 1, skipped: 0 },
      head: 'abcdef1234567890abcdef1234567890abcdef12',
      pullRequest: 7,
      branch: 'main',
    }),
    '1 test passed on commit abcdef1. Pull request #7 is merged into main.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: { passed: 4, skipped: 2 },
      head: '1234567890abcdef1234567890abcdef12345678',
      pullRequest: 3,
      branch: 'release',
    }),
    '4 tests passed (2 skipped) on commit 1234567. Pull request #3 is merged into release.',
  );
  assert.equal(
    deliveryMergedMessage({
      cases: null,
      head: '9876543210abcdef9876543210abcdef98765432',
      pullRequest: 9,
      branch: 'main',
    }),
    'Tests passed on commit 9876543. Pull request #9 is merged into main.',
  );
});

test('V1.127 Part A: redTest wording stays focused and mayNeedEnvironment separates env-dependent failures', () => {
  assert.equal(
    cures.redTest,
    'A test failed; its name stands under "failures". Nothing was merged. Repair the cause, commit, push and run Temrax again.',
  );
  assert.doesNotMatch(cures.redTest, /variable|evidence\.stack/iu);
  assert.match(cures.redTestEnvironment, /--test-environment/u);
  assert.match(cures.redTestOfCommandEnvironment, /evidence\.stack\.environment/u);

  for (const plain of [
    "AssertionError: expected '7,10' to be '7.10'",
    'Error: failed',
    "TypeError: Cannot read properties of undefined (reading 'total')",
    'expected 0 to strictly equal 1',
  ]) {
    assert.equal(mayNeedEnvironment(plain), false, plain);
  }
  for (const envError of [
    'Error: DATABASE_URL is not set',
    'Error: missing required STRIPE_SECRET',
    'TypeError: process.env.API_TOKEN is undefined',
    "KeyError: 'REDIS_HOST'",
    'Error: connect ECONNREFUSED 127.0.0.1:5432',
    'Missing environment variable for test database',
  ]) {
    assert.equal(mayNeedEnvironment(envError), true, envError);
  }
});
