// Counter-test of claim 3, written from the contract texts alone; the expected states, the toy
// obligations and the fakes are in support/claim-3-oracle.ts. Scenarios: grant states and ignored
// files; bytes and inputs that move while the command runs are in claim-3-oracle-5.test.ts.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { temporaryFolder } from './support/world.ts';
import {
  type Grant,
  outputsFolder,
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

test('claim 3 oracle: grant states and their twin', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const grant = (overrides: Partial<Grant>) => ({
    reuse: { grant: { ...s.grant, ...overrides }, resume: null },
  });
  await step(t, s, 'grant/A', () => s.execute('A', full));
  await step(t, s, 'grant/absent', () => s.execute('absent', full));
  await step(t, s, 'grant/null', () =>
    s.execute('null', full, { reuse: { grant: null, resume: null } }),
  );
  await step(t, s, 'grant/adapter', () =>
    s.execute('adapter', full, grant({ adapter: 'toy-other-stack' })),
  );
  await step(t, s, 'grant/version', () => s.execute('version', full, grant({ version: 2 })));
  await step(t, s, 'grant/upper-case', () =>
    s.execute('upper-case', full, grant({ evidence: s.grant.evidence.toUpperCase() })),
  );
  await step(t, s, 'grant/short', () =>
    s.execute('short', full, grant({ evidence: s.grant.evidence.slice(1) })),
  );
  await step(t, s, 'grant/not-hex', () =>
    s.execute('not-hex', full, grant({ evidence: 'g'.repeat(64) })),
  );
  await step(t, s, 'grant/resume', () =>
    s.execute('resume', full, { reuse: { grant: null, resume: s.runs.get('A')!.id } }),
  );
  await step(t, s, 'grant/twin', () => s.execute('twin', full, grant({})));
  await step(t, s, 'grant/again', () => s.execute('again', full, grant({})));
});

test('claim 3 oracle: ignored files and a step own outputs', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  const repository = s.world.toy.repository;
  // An ignored file nobody writes, such as a dependency folder.
  const vendor = join(repository, 'toy-build-output', 'vendor', 'shared.js');
  mkdirSync(join(repository, 'toy-build-output', 'vendor'), { recursive: true });
  writeFileSync(vendor, 'export const shared = 1;\n');
  await step(t, s, 'ignored/A', () => s.execute('A', full));
  await step(t, s, 'ignored/own-output', () => s.execute('own-output', full, reuse));
  await step(t, s, 'ignored/rewritten', async () => {
    const { receipt } = await receiptOf(s, 'A', 'build');
    assert.ok(receipt.outputs, 'a build step with outputs names an outputs manifest');
    removeArtifact(s, receipt.outputs);
    return s.execute('rewritten', full, reuse);
  });
  await step(t, s, 'ignored/vendor-changed', () => {
    writeFileSync(vendor, 'export const shared = 2;\n');
    return s.execute('vendor-changed', full, reuse);
  });
  await step(t, s, 'ignored/vendor-twin', () => s.execute('vendor-twin', full, reuse));
  await step(t, s, 'ignored/other-output', () => {
    appendFileSync(join(repository, outputsFolder, 'main.js'), '// changed\n');
    return s.execute('other-output', full, { ...reuse, unqualified: ['build'] });
  });
  // An ignored link (a junction on Windows) to a folder outside the checkout.
  const outside = temporaryFolder(t, 'outside');
  const link = join(repository, 'toy-build-output', 'outside');
  await step(t, s, 'ignored/link-out', async () => {
    symlinkSync(outside, link, 'junction');
    try {
      return await s.execute('link-out', full, reuse);
    } finally {
      // Removes the link itself, never what it leads to.
      if (process.platform === 'win32') rmdirSync(link);
      else unlinkSync(link);
    }
  });
});
