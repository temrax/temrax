// Counter-test of claim 3, continued (see claim-3-oracle.test.ts and support/claim-3-oracle.ts):
// one byte inside and outside the declared scopes, and inputs that move while the command runs.
import { test, type TestContext } from 'node:test';
import { toyFiles } from './support/world.ts';
import {
  type Admitted,
  groupsOf,
  type Action,
  scenario,
  check,
  type Scenario,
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

test('claim 3 oracle: inputs that move while the command runs', async (t) => {
  const s = await scenario(t, ['build', 'alpha']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const alphaRun = await s.admit(['toy-beta']);
  const touch = { script: { alpha: ['touch'] as Action[] } };
  await step(t, s, 'during/A', () => s.execute('A', alphaRun, touch));
  await step(t, s, 'during/after', () => s.execute('after', alphaRun, { ...reuse, ...touch }));
  await step(t, s, 'during/twin', () => s.execute('twin', alphaRun, { ...reuse, ...touch }));
});
