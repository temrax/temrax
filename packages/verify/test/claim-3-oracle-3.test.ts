// Counter-test of claim 3, continued (see claim-3-oracle.test.ts and support/claim-3-oracle.ts):
// receipts, names, hosts and outputs. Newer failures and retries are in claim-3-oracle-2.test.ts;
// resume, records, ancestry, profiles and journals in claim-3-oracle-4.test.ts.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  type Admitted,
  outputsFolder,
  groupsOf,
  scenario,
  check,
  type Scenario,
  removeArtifact,
  alterArtifact,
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

test('claim 3 oracle: an incomplete receipt', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit(['toy-alpha']);
  await step(t, s, 'receipt/A', () => s.execute('A', full));
  await step(t, s, 'receipt/report-removed', async () => {
    const { receipt } = await receiptOf(s, 'A', 'beta');
    assert.ok(receipt.report);
    removeArtifact(s, receipt.report);
    return s.execute('report-removed', full, reuse);
  });
  await step(t, s, 'receipt/report-altered', async () => {
    const { receipt } = await receiptOf(s, 'report-removed', 'beta');
    assert.ok(receipt.report);
    alterArtifact(s, receipt.report);
    return s.execute('report-altered', full, { ...reuse, salt: 'altered' });
  });
  await step(t, s, 'receipt/manifest-removed', async () => {
    const { receipt } = await receiptOf(s, 'A', 'build');
    assert.ok(receipt.outputs, 'a build step with outputs names an outputs manifest');
    removeArtifact(s, receipt.outputs);
    return s.execute('manifest-removed', full, reuse);
  });
  await step(t, s, 'receipt/twin', () => s.execute('twin', full, reuse));
  await step(t, s, 'receipt/record-removed', async () => {
    const { execution } = await receiptOf(s, 'manifest-removed', 'build');
    removeArtifact(s, execution);
    // Salted: the unsalted beta report's store entry was altered above and is never written over.
    return s.execute('record-removed', full, { ...reuse, salt: 'after-damage' });
  });
});

test('claim 3 oracle: same-name obligations, labels, adapter and step fields', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const second = { reuse: { grant: { ...s.grant, version: 2 }, resume: null } };
  await step(t, s, 'name/A', async () => s.execute('A', await s.admit(['toy-alpha'])));
  const replan = async (beta: string, adapterVersion = 1) => {
    s.names = ['build', beta];
    const { plan, inventory } = await s.world.planNow({ groups: groupsOf(beta), adapterVersion });
    s.current = { ...s.current, plan, inventory };
    s.rebind(s.current.profile);
    return s.admit(['toy-alpha']);
  };
  await step(t, s, 'name/members', async () => s.execute('members', await replan('pair'), reuse));
  await step(t, s, 'name/label', async () => s.execute('label', await replan('renamed'), reuse));
  let versionTwo: Admitted | null = null;
  await step(t, s, 'name/adapter', async () => {
    versionTwo = await replan('beta', 2);
    return s.execute('adapter', versionTwo, second);
  });
  await step(t, s, 'name/adapter-twin', () => s.execute('adapter-twin', versionTwo!, second));
  await step(t, s, 'name/risk', async () => s.execute('risk', await replan('risky', 2), second));
});

test('claim 3 oracle: another host', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const reuse = { grant: s.grant, resume: null };
  await step(t, s, 'host/A', () => s.execute('A', full));
  await step(t, s, 'host/other', () => s.execute('other', full, { reuse, host: 'two' }));
  await step(t, s, 'host/back', () => s.execute('back', full, { reuse, host: 'one' }));
  await step(t, s, 'host/arch', () => s.execute('arch', full, { reuse, host: 'arch' }));
});

test('claim 3 oracle: changed outputs on disk', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const output = join(s.world.toy.repository, outputsFolder);
  await step(t, s, 'outputs/A', () => s.execute('A', full));
  await step(t, s, 'outputs/altered', () => {
    appendFileSync(join(output, 'main.js'), '// changed\n');
    return s.execute('altered', full, reuse);
  });
  await step(t, s, 'outputs/removed', () => {
    rmSync(output, { recursive: true, force: true });
    return s.execute('removed', full, reuse);
  });
  await step(t, s, 'outputs/added', () => {
    writeFileSync(join(output, 'extra.js'), 'export {};\n');
    return s.execute('added', full, reuse);
  });
  await step(t, s, 'outputs/twin', () => s.execute('twin', full, reuse));
});
