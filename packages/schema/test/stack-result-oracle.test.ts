// Counter-test: an oracle written independently of the implementation, from the requirements, the
// architecture records and the contract texts only (its ambiguity list is in the module; the first
// comparison found no disagreement, so no row was adjusted). Every row must agree with the
// protocol readers and the verify result reader.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseStackRequest, parseStackResponse } from '@temrax/schema/stack-protocol';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import oracle from './support/stack-result-oracle.mjs';

// Values in the form of a secret are built here, so the oracle holds none.
const canaries: [RegExp, () => string][] = [
  [/<toy-secret:token>/gu, () => ['sk', 'invented'.repeat(4)].join('-')],
  [/<toy-secret:credential-url>/gu, () => 'https://toyuser' + ':' + 'toypassword' + '@'],
];
const fill = (text: string) =>
  canaries.reduce((value, [pattern, build]) => value.replace(pattern, build), text);
function outcome(read: () => unknown): string {
  try {
    read();
    return 'accept';
  } catch (error) {
    if (error instanceof Error && 'code' in error) return String(error.code);
    throw error;
  }
}

test('oracle: requests as an adapter reads them', () => {
  assert.ok(oracle.requests.length >= 400);
  for (const row of oracle.requests)
    assert.equal(
      outcome(() => parseStackRequest(fill(row.text))),
      row.expect,
      row.name,
    );
});

test('oracle: answers read against their request', () => {
  assert.ok(oracle.responses.length >= 400);
  for (const row of oracle.responses)
    assert.equal(
      outcome(() => parseStackResponse(fill(row.response), fill(row.request))),
      row.expect,
      row.name,
    );
});

test('oracle: verify results', () => {
  assert.ok(oracle.results.length >= 200);
  for (const row of oracle.results)
    assert.equal(
      outcome(() => parseVerifyResult(fill(row.text))),
      row.expect,
      row.name,
    );
});
