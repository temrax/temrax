// Counter-test of claim 3, continued (see claim-3-oracle.test.ts and support/claim-3-oracle.ts):
// newer failures and retries. Receipts, names, hosts and outputs are in claim-3-oracle-3.test.ts;
// resume, records, ancestry, profiles and journals in claim-3-oracle-4.test.ts.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  groupsOf,
  type Action,
  scenario,
  check,
  type Scenario,
  removeArtifact,
  receiptOf,
} from './support/claim-3-oracle.ts';

// The cases are registered here and not in the support module: Node's JUnit reporter names the file
// that registers a case as its file, and the node runner of `temrax verify` takes evidence only from
// the test files of the step (support/claim-3-oracle.ts must register nothing).
/** Runs one row as a subtest: `act` starts the run, the row judges it. */
async function step(
  t: TestContext,
  s: Scenario,
  key: string,
  act: () => Promise<unknown>,
): Promise<void> {
  await t.test(key, async () => {
    await act();
    await check(s, key);
  });
}

test('claim 3 oracle: newer failure of the same obligation versus a newer pass', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const betaOnly = await s.admit(['toy-alpha']);
  await step(t, s, 'same/A', () => s.execute('A', full));
  await step(t, s, 'same/red', () =>
    s.execute('red', betaOnly, { script: { beta: ['fail', 'fail'] } }),
  );
  await step(t, s, 'same/after-red', () => s.execute('after-red', full, reuse));
  await step(t, s, 'same/launch', () =>
    s.execute('launch', betaOnly, { script: { beta: ['launch_failed'] } }),
  );
  await step(t, s, 'same/after-launch', () => s.execute('after-launch', full, reuse));
  await step(t, s, 'same/pass', () => s.execute('pass', full));
  await step(t, s, 'same/after-pass', () => s.execute('after-pass', full, reuse));
});

test('claim 3 oracle: newer failure of an overlapping obligation versus a newer pass', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta', 'only'], groupsOf('beta', 'only'));
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const onlyRun = await s.admit(['toy-alpha', 'toy-beta']);
  await step(t, s, 'overlap/A', () => s.execute('A', full));
  await step(t, s, 'overlap/pass', async () => {
    const { receipt } = await receiptOf(s, 'A', 'only');
    assert.ok(receipt.report);
    removeArtifact(s, receipt.report);
    return s.execute('pass', full, reuse);
  });
  await step(t, s, 'overlap/after-pass', () => s.execute('after-pass', full, reuse));
  await step(t, s, 'overlap/red', () =>
    s.execute('red', onlyRun, { script: { only: ['fail', 'fail'] } }),
  );
  await step(t, s, 'overlap/after-red', () => s.execute('after-red', full, reuse));
});

test('claim 3 oracle: a failure of another test kind over the same member', async (t) => {
  const s = await scenario(
    t,
    ['build', 'alpha', 'beta', 'integration'],
    groupsOf('beta', 'integration'),
  );
  const full = await s.admit();
  await step(t, s, 'kind/A', () => s.execute('A', full));
  await step(t, s, 'kind/red', async () =>
    s.execute('red', await s.admit(['toy-alpha', 'toy-beta']), {
      script: { integration: ['fail', 'fail'] },
    }),
  );
  await step(t, s, 'kind/after-red', () =>
    s.execute('after-red', full, { reuse: { grant: s.grant, resume: null } }),
  );
});

test('claim 3 oracle: a retried original', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const retry = { script: { beta: ['fail', 'pass'] as Action[] } };
  await step(t, s, 'retry/A', () => s.execute('A', full, retry));
  await step(t, s, 'retry/first', () => s.execute('first', full, reuse));
  await step(t, s, 'retry/again', () => s.execute('again', full, retry));
  await step(t, s, 'retry/after-retry', () => s.execute('after-retry', full, reuse));
  await step(t, s, 'retry/twin', () => s.execute('twin', full, reuse));
});
