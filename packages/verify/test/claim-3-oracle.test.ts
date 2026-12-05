// Counter-test of claim 3, written from the contract texts alone; the expected states, the toy
// obligations and the fakes are in support/claim-3-oracle.ts. Scenarios: grant states, bytes, ignored
// files, inputs that move while the command runs.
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
import { temporaryFolder, toyFiles } from './support/world.ts';
import {
  type Admitted,
  type Grant,
  outputsFolder,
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

test('claim 3 oracle: one byte inside and outside the declared scopes', async (t) => {
  const s = await scenario(
    t,
    ['build', 'alpha', 'beta', 'scopeless'],
    groupsOf('beta', 'scopeless'),
  );
  const reuse = { reuse: { grant: s.grant, resume: null } };
  // A tracked shared runner configuration, outside every declared scope, that any step may read.
  await s.moveHead({ 'toy-runner.json': '{"timeout":10}\n' }, 'Toy shared runner configuration');
  await step(t, s, 'bytes/A', async () => s.execute('A', await s.admit()));
  const docs = toyFiles()['docs/toy.md'] + 'More.\n';
  let head: Admitted | null = null;
  await step(t, s, 'bytes/outside', async () => {
    await s.moveHead({ 'docs/toy.md': docs.replace('More.', 'More!') }, 'Toy docs byte');
    head = await s.admit();
    return s.execute('outside', head, reuse);
  });
  await step(t, s, 'bytes/outside-twin', () => s.execute('outside-twin', head!, reuse));
  await step(t, s, 'bytes/config', async () => {
    await s.moveHead({ 'toy-runner.json': '{"timeout":20}\n' }, 'Toy configuration byte');
    head = await s.admit();
    return s.execute('config', head, reuse);
  });
  await step(t, s, 'bytes/config-twin', () => s.execute('config-twin', head!, reuse));
  await step(t, s, 'bytes/inside', async () => {
    await s.moveHead({ 'toy/src/beta.ts': 'export const beta = 5;\n' }, 'Toy beta byte');
    return s.execute('inside', await s.admit(), reuse);
  });
  await step(t, s, 'bytes/flip', async () => {
    await s.moveHead({ 'toy/src/beta.ts': 'export const beta = broken;\n' }, 'Toy beta flip');
    return s.execute('flip', await s.admit(['toy-alpha', 'toy-scopeless']), reuse);
  });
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

test('claim 3 oracle: inputs that move while the command runs', async (t) => {
  const s = await scenario(t, ['build', 'alpha']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const alphaRun = await s.admit(['toy-beta']);
  const touch = { script: { alpha: ['touch'] as Action[] } };
  await step(t, s, 'during/A', () => s.execute('A', alphaRun, touch));
  await step(t, s, 'during/after', () => s.execute('after', alphaRun, { ...reuse, ...touch }));
  await step(t, s, 'during/twin', () => s.execute('twin', alphaRun, { ...reuse, ...touch }));
});
