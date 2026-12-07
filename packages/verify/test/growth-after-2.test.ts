// Case growth after the run, continued (see growth-after.test.ts): the basis of an earlier green
// run, a green record that is not what its run wrote, and a pointer that names another scaffold.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inventoryAnswer, newRun, passing, verificationWorld } from './support/verification.ts';
import { nextCandidate } from './support/growth-after-cases.ts';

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
