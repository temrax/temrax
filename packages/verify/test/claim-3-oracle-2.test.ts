// Counter-test of claim 3, continued (see claim-3-oracle.test.ts and support/claim-3-oracle.ts):
// newer failures, retries, receipts, names, hosts, outputs, resume, records, ancestry, profiles and
// journals.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { toyContract, toyFiles } from './support/world.ts';
import {
  type Admitted,
  reused,
  blocked,
  outputsFolder,
  groupsOf,
  type Action,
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
