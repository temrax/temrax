// Case growth after the run, before any green result, for runners without a list mode
// (REQ-VERIFY-016), and the green pointers it reads (claim 8). Fixtures are invented.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { basisRun, readGreenPointer } from '../src/index.ts';
import { ends, toyReport } from './support/execution.ts';
import {
  inventoryAnswer,
  newRun,
  passing,
  verificationWorld,
  type VerificationWorld,
} from './support/verification.ts';

const architect = { role: 'architect', profile: 'toy-architect' };
const started = (world: VerificationWorld) => world.witnessed.length;

/** A second candidate commit of the same change: a new head, the same base plan. */
async function nextCandidate(world: VerificationWorld, text: string) {
  // The last run's reports go first: they are not part of the change.
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  world.world.toy.commit({ 'toy/src/alpha.ts': `export const alpha = ${text};\n` }, 'Toy again');
  return (await world.world.planNow()).plan;
}

test('a not_listable run is compared after the run, before any green result', async (t) => {
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const unlisted = (plan = world.world.plan) =>
    inventoryAnswer(plan, { alpha: 'not_listable', beta: 'not_listable' });
  // The first run of the package: its own scaffold is the basis, so it is green.
  const first = await world.approveCounted(unlisted());
  const run1 = await world.verify(unlisted(), first.digest, passing({ alpha: 5, beta: 5 }));
  assert.equal(run1.result.verdict, 'passed');
  assert.ok(run1.green !== null);
  const growth = {
    initial: first.scaffoldDigest,
    previous: first.scaffoldDigest,
    decision: 'within' as const,
    approver: null,
  };

  // Above the threshold on the run's own reports: blocked, no green record, no pointer.
  const plan2 = await nextCandidate(world, '5');
  const second = await world.approveCounted(unlisted(plan2), { growth }, plan2);
  const run2 = newRun();
  const grown = await world.verify(
    unlisted(plan2),
    second.digest,
    passing({ alpha: 7, beta: 5 }),
    plan2,
    run2,
  );
  assert.equal(grown.execution?.outcome, 'executed');
  assert.equal(grown.execution?.outcome === 'executed' && grown.execution.verdict, 'passed');
  assert.equal(grown.result.verdict, 'blocked');
  assert.equal(grown.result.reason, 'growth_unapproved');
  assert.equal(grown.green, null);
  assert.equal(readGreenPointer(world.journalRoot, run2), null);
  assert.deepEqual(
    grown.growth?.growth.map((entry) => [entry.dimension, entry.name, entry.basis, entry.current]),
    [['group', 'toy-alpha', 5, 7]],
  );

  // Within the threshold on the reports: green.
  const within = await world.verify(
    unlisted(plan2),
    second.digest,
    passing({ alpha: 6, beta: 6 }),
    plan2,
  );
  assert.equal(within.result.verdict, 'passed');
  assert.ok(within.green !== null);
  // The same growth approved: green.
  const approved = await world.approveCounted(
    unlisted(plan2),
    { growth: { ...growth, decision: 'approved', approver: architect } },
    plan2,
  );
  const allowed = await world.verify(
    unlisted(plan2),
    approved.digest,
    passing({ alpha: 7, beta: 5 }),
    plan2,
  );
  assert.equal(allowed.result.verdict, 'passed');
});

test('after the run, a basis plan without a green run is a missing inventory', async (t) => {
  const world = await verificationWorld(t);
  const unlisted = (plan = world.world.plan) =>
    inventoryAnswer(plan, { alpha: 'not_listable', beta: 'not_listable' });
  // The first approval never ran green: its run is red.
  const first = await world.approveCounted(unlisted());
  const red = await world.verify(unlisted(), first.digest, {
    ...passing(),
    alpha: ends(1, toyReport({ passed: 0, failed: 3 })),
  });
  assert.equal(red.result.verdict, 'failed');
  assert.equal(red.green, null);
  const plan2 = await nextCandidate(world, '6');
  const growth = {
    initial: first.scaffoldDigest,
    previous: null,
    decision: 'within' as const,
    approver: null,
  };
  const second = await world.approveCounted(unlisted(plan2), { growth }, plan2);
  const blocked = await world.verify(unlisted(plan2), second.digest, passing(), plan2);
  assert.equal(blocked.result.reason, 'inventory_missing');
  assert.equal(blocked.green, null);
  // Listed steps are judged before the start and need no run of the basis.
  const listed = await world.approveCounted(
    inventoryAnswer(plan2),
    {
      growth: {
        initial: (await world.approveCounted(inventoryAnswer(plan2))).scaffoldDigest,
        previous: null,
        decision: 'within',
        approver: null,
      },
    },
    plan2,
  );
  assert.equal(
    (await world.verify(inventoryAnswer(plan2), listed.digest, passing(), plan2)).result.verdict,
    'passed',
  );
});

test('a green pointer that cannot be read exactly hides no basis run (claim 8)', async (t) => {
  const world = await verificationWorld(t);
  const unlisted = inventoryAnswer(world.world.plan, {
    alpha: 'not_listable',
    beta: 'not_listable',
  });
  const first = await world.approveCounted(unlisted);
  const run1 = newRun();
  await world.verify(unlisted, first.digest, passing(), undefined, run1);
  assert.ok(readGreenPointer(world.journalRoot, run1) !== null);
  const found = await basisRun(
    world.journalRoot,
    world.store,
    world.world.store,
    first.scaffoldDigest,
  );
  assert.ok(found !== null);
  assert.deepEqual([...found.cases.values()].sort(), [3, 3]);
  for (const text of [
    '{"green":"' + 'a'.repeat(64) + '"}',
    '{"green": "' + 'a'.repeat(64) + '"}\n',
    '{"green":"' + 'A'.repeat(64) + '"}\n',
    '{"green":"' + 'a'.repeat(64) + '","extra":1}\n',
    '',
  ]) {
    const other = newRun();
    const folder = join(world.journalRoot, other);
    await import('node:fs').then((fs) => fs.mkdirSync(folder, { recursive: true }));
    writeFileSync(join(folder, 'green'), text);
    assert.throws(() => readGreenPointer(world.journalRoot, other), { name: 'JournalRefusal' });
    await assert.rejects(
      basisRun(world.journalRoot, world.store, world.world.store, first.scaffoldDigest),
      { name: 'JournalRefusal' },
    );
    await import('node:fs').then((fs) => fs.rmSync(folder, { recursive: true }));
  }
});

test('the plan run again under its own approval is compared with its own earlier green run', async (t) => {
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const unlisted = inventoryAnswer(world.world.plan, {
    alpha: 'not_listable',
    beta: 'not_listable',
  });
  // The first approval of the package: its own scaffold is its basis.
  const own = await world.approveCounted(unlisted);
  const first = await world.verify(unlisted, own.digest, passing({ alpha: 5, beta: 5 }));
  assert.equal(first.result.verdict, 'passed');
  // The same head and approval again, with many more cases in the reports.
  const grown = await world.verify(unlisted, own.digest, passing({ alpha: 50, beta: 5 }));
  assert.equal(grown.result.verdict, 'blocked');
  assert.equal(grown.result.reason, 'growth_unapproved');
  assert.equal(grown.green, null);
  // The twin: the same cases again pass.
  const same = await world.verify(unlisted, own.digest, passing({ alpha: 5, beta: 5 }));
  assert.equal(same.result.verdict, 'passed');
});

test('a basis green record that is not what its run wrote lends no counts', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { canonicalText, readGreenRecord } = await import('../src/index.ts');
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const unlisted = (plan = world.world.plan) =>
    inventoryAnswer(plan, { alpha: 'not_listable', beta: 'not_listable' });
  const first = await world.approveCounted(unlisted());
  const run1 = newRun();
  const green = await world.verify(unlisted(), first.digest, passing(), undefined, run1);
  assert.ok(green.green !== null);
  // A step record with many more cases, stored but never journalled, put into a replacement green
  // record of the same run and scaffold, and the run's pointer turned to it.
  const record = (await readGreenRecord(world.store, green.green!))!;
  const alpha = world.stepOf('alpha').id;
  const entry = record.steps.find((item) => item.step === alpha)!;
  const original = JSON.parse(Buffer.from((await world.store.get(entry.record))!).toString('utf8'));
  const inflated = {
    ...original,
    receipt: { ...original.receipt, cases: { total: 900, passed: 900, failed: 0, skipped: 0 } },
  };
  const forgedStep = await world.store.put(Buffer.from(canonicalText(inflated), 'utf8'));
  const forged = await world.store.put(
    Buffer.from(
      canonicalText({
        ...record,
        steps: record.steps.map((item) =>
          item.step === alpha ? { step: alpha, record: forgedStep } : item,
        ),
      }),
      'utf8',
    ),
  );
  const pointer = join(world.journalRoot, run1, 'green');
  const genuine = readFileSync(pointer, 'utf8');
  writeFileSync(pointer, `{"green":"${forged}"}\n`);
  const plan2 = await nextCandidate(world, '7');
  const growth = {
    initial: first.scaffoldDigest,
    previous: first.scaffoldDigest,
    decision: 'within' as const,
    approver: null,
  };
  const second = await world.approveCounted(unlisted(plan2), { growth }, plan2);
  const refused = await world.verify(
    unlisted(plan2),
    second.digest,
    passing({ alpha: 800 }),
    plan2,
  );
  assert.equal(refused.result.verdict, 'blocked');
  assert.equal(refused.result.reason, 'inventory_missing');
  // The twin: with the genuine pointer the same growth is judged against the real counts.
  writeFileSync(pointer, genuine);
  const judged = await world.verify(unlisted(plan2), second.digest, passing({ alpha: 800 }), plan2);
  assert.equal(judged.result.reason, 'growth_unapproved');
});

test('a pointer whose record names another scaffold hides no basis of the same approval', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { canonicalText, readGreenRecord } = await import('../src/index.ts');
  const world = await verificationWorld(t, { verify: { growthApproval: 20 } });
  const unlisted = inventoryAnswer(world.world.plan, {
    alpha: 'not_listable',
    beta: 'not_listable',
  });
  const own = await world.approveCounted(unlisted);
  const run1 = newRun();
  const first = await world.verify(
    unlisted,
    own.digest,
    passing({ alpha: 5, beta: 5 }),
    undefined,
    run1,
  );
  assert.ok(first.green !== null);
  // A canonical copy of the first run's record naming another scaffold, and its pointer turned to it:
  // a scaffold filter that trusted it would skip the basis and take the first-run exception.
  const record = (await readGreenRecord(world.store, first.green!))!;
  const copy = await world.store.put(
    Buffer.from(canonicalText({ ...record, scaffold: 'e'.repeat(64) }), 'utf8'),
  );
  const pointer = join(world.journalRoot, run1, 'green');
  const genuine = readFileSync(pointer, 'utf8');
  writeFileSync(pointer, `{"green":"${copy}"}\n`);
  const refused = await world.verify(unlisted, own.digest, passing({ alpha: 50, beta: 5 }));
  assert.equal(refused.result.verdict, 'blocked');
  assert.equal(refused.result.reason, 'inventory_missing');
  assert.equal(refused.green, null);
  // The twin: the genuine pointer makes the first run the basis, and the growth is judged.
  writeFileSync(pointer, genuine);
  const judged = await world.verify(unlisted, own.digest, passing({ alpha: 50, beta: 5 }));
  assert.equal(judged.result.reason, 'growth_unapproved');
});
