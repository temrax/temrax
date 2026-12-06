// Counter-test of claim 3, continued (see claim-3-oracle.test.ts and support/claim-3-oracle.ts):
// resume, records, ancestry, profiles and journals. Newer failures and retries are in
// claim-3-oracle-2.test.ts; receipts, names, hosts and outputs in claim-3-oracle-3.test.ts.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { toyContract, toyFiles } from './support/world.ts';
import {
  type Admitted,
  groupsOf,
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

test('claim 3 oracle: a resume limited to a named run', async (t) => {
  const s = await scenario(t, ['build', 'beta']);
  const full = await s.admit(['toy-alpha']);
  const resume = (label: string | null) => ({
    reuse: { grant: s.grant, resume: label === null ? null : s.runs.get(label)!.id },
  });
  await step(t, s, 'resume/A', () => s.execute('A', full));
  await step(t, s, 'resume/blocked', () => s.execute('blocked', full, { unqualified: ['beta'] }));
  await step(t, s, 'resume/named', () => s.execute('named', full, resume('blocked')));
  await step(t, s, 'resume/first', () => s.execute('first', full, resume('A')));
  await step(t, s, 'resume/of-reuser', () => s.execute('of-reuser', full, resume('first')));
  await step(t, s, 'resume/open', () => s.execute('open', full, resume(null)));
  await step(t, s, 'resume/broken-list', () => {
    appendFileSync(join(s.journalRoot, s.runs.get('first')!.id, 'reused'), 'not a record\n');
    return s.execute('broken-list', full, resume('first'));
  });
});

test('claim 3 oracle: records whose digests are not the binding', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const full = await s.admit();
  const reuse = { grant: s.grant, resume: null };
  const own = { basePlan: s.current.plan, contract: s.world.contract, approvals: s.world.store };
  await step(t, s, 'records/A', () => s.execute('A', full));
  await step(t, s, 'records/contract', () =>
    s.execute('contract', full, {
      reuse,
      records: { ...own, contract: toyContract({ protective: true }) },
    }),
  );
  await step(t, s, 'records/plan', async () => {
    const other = await s.world.planNow({ groups: groupsOf('beta'), adapterVersion: 2 });
    return s.execute('plan', full, { reuse, records: { ...own, basePlan: other.plan } });
  });
  await step(t, s, 'records/missing', () => s.execute('missing', full, { reuse, records: 'none' }));
  await step(t, s, 'records/twin', () => s.execute('twin', full, { reuse, records: own }));
});

test('claim 3 oracle: ancestry of the original head', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  await step(t, s, 'ancestry/A', async () => s.execute('A', await s.admit()));
  let sibling: Admitted | null = null;
  await step(t, s, 'ancestry/sibling', async () => {
    rmSync(join(s.world.toy.repository, 'reports'), { recursive: true, force: true });
    s.world.toy.run('reset', '--quiet', '--hard', s.world.base);
    await s.moveHead(
      {
        'toy/src/alpha.ts': 'export const alpha = 4;\n',
        'docs/toy.md': toyFiles()['docs/toy.md'] + 'More.\n',
      },
      'Toy candidate on a sibling commit',
    );
    assert.equal(
      s.world.toy.run('rev-parse', 'HEAD^{tree}'),
      s.runs.get('A')!.admission.binding.tree,
    );
    sibling = await s.admit();
    return s.execute('sibling', sibling, reuse);
  });
  await step(t, s, 'ancestry/twin', () => s.execute('twin', sibling!, reuse));
});

test('claim 3 oracle: another environment profile', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  await step(t, s, 'profile/A', async () => s.execute('A', await s.admit()));
  let other: Admitted | null = null;
  await step(t, s, 'profile/other', async () => {
    s.rebind('two');
    other = await s.admit();
    return s.execute('other', other, reuse);
  });
  await step(t, s, 'profile/twin', () => s.execute('twin', other!, reuse));
  await step(t, s, 'profile/moved', async () => {
    const docs = toyFiles()['docs/toy.md'] + 'More.\n';
    await s.moveHead({ 'docs/toy.md': docs.replace('More.', 'More!') }, 'Toy docs byte');
    return s.execute('moved', await s.admit(), reuse);
  });
});

test('claim 3 oracle: journals that are torn or broken', async (t) => {
  const s = await scenario(t, ['build', 'alpha', 'beta']);
  const reuse = { reuse: { grant: s.grant, resume: null } };
  const full = await s.admit();
  await step(t, s, 'journal/A', () => s.execute('A', full));
  await step(t, s, 'journal/intact', () => s.execute('intact', full, reuse));
  const journalOfA = () => join(s.journalRoot, s.runs.get('A')!.id, 'journal');
  await step(t, s, 'journal/torn', () => {
    appendFileSync(journalOfA(), '{"entry":"st');
    return s.execute('torn', full, reuse);
  });
  await step(t, s, 'journal/broken', () => {
    appendFileSync(journalOfA(), '\n');
    return s.execute('broken', full, reuse);
  });
});
