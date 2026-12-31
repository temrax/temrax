// Why a delivery stops for its criteria, and what it says then.
import assert from 'node:assert/strict';
import test from 'node:test';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import {
  commit,
  countedStock,
  deliveries,
  measured,
  stock,
  withInstructions,
} from './support/criteria.ts';
import { example } from './support/deliver-main.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { command, configuration } from './support/test-command.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('an unreadable name gets the spelling rule and a measured lowercase name delivers', async (t) => {
  for (const name of ['nanDiscount', 'nan-discount']) {
    const at = await withInstructions(t);
    const { deliver } = deliveries(at);
    commit(
      at.world.work,
      `Criterion ${name}: discount on an empty cart => 0`,
      measured(`await t.test('${name}=' + (5 - 5), () => {});`),
    );
    const { exit, answer } = await deliver();
    if (name === 'nanDiscount') {
      assert.equal(answer.reason, 'criteria_unreadable');
      assert.equal(answer.unreadable[0].why, 'unreadable');
      assert.match(answer.message, /one line as Criterion <name>: <request> => <value>/u);
      assert.match(
        answer.message,
        /lowercase name like nan-discount .*64 characters.*a-z, 0-9, - or _/u,
      );
      assert.match(answer.message, /1 to 200 characters each/u);
      assert.equal(at.service.advances().length, 0);
    } else {
      assert.equal(exit, 0, JSON.stringify(answer));
      assert.equal(answer.proof.state, 'verified');
    }
  }
});

test('naming a result without reporting it still gets one criteria stop before publication', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  const { work } = at.world;
  commit(work, 'Adjust stock', measured(''));
  assert.equal((await deliver()).answer.reason, 'criteria_missing');
  const head = commit(work, stock);
  const second = await deliver();
  assert.equal(second.answer.reason, 'proof_missing', JSON.stringify(second.answer));
  assert.match(second.answer.message, /This is the only stop for criteria on this branch/u);
  assert.deepEqual(at.service.advances(), []);
  assert.equal(git(work, ['rev-parse', 'HEAD']), head);
  const ignored = await deliver();
  assert.equal(ignored.exit, 0, JSON.stringify(ignored.answer));
  assert.equal(ignored.answer.outcome, 'merged');
  assert.equal(ignored.answer.proof.state, 'open');
  assert.equal(at.service.advances().length, 1);
});

test('the first stop names a fixed report beside a computed name but leaves a measurement alone', async (t) => {
  for (const fixed of [true, false]) {
    const at = await setup(t);
    const { deliver } = deliveries(at);
    commit(
      at.world.work,
      stock + '\nCriterion cost: total cost => 5',
      measured(
        (fixed ? "await t.test('units-after=2', () => {});" : countedStock) +
          "const suffix = 'st'; await t.test(`co${suffix}=` + (2 + 3), () => {});",
      ),
    );
    const { answer } = await deliver();
    assert.equal(answer.reason, 'proof_missing');
    assert.equal(
      answer.message,
      'Nothing was tested or merged yet. ' +
        (fixed ? 'The test writes the expected text itself for: units-after. ' : '') +
        'Temrax found no literal match for cost (expected "5"). Write each name in full in a test file. Use it in only one test in the project. This is the only stop for criteria on this branch on this computer.',
    );
    assert.deepEqual(at.service.advances(), []);
  }
});

test('two results in one proof write need measured values for both names', async (t) => {
  for (const literal of [true, false]) {
    const at = await setup(t, 'command', false, {
      configText: JSON.stringify(
        configuration([
          command({
            args: ['--test', '--test-reporter=junit', 'test/a.test.mjs'],
            reports: 'stdout',
          }),
        ]),
      ),
      files: VERIFIED_PROJECT,
    });
    const pair = literal
      ? '"item-count=1\\nsummary-text=1 accepted\\n"'
      : "'item-count=' + result.count + '\\nsummary-text=' + result.message + '\\n'";
    commit(
      at.world.work,
      'Criterion item-count: accepted entries => 1\nCriterion summary-text: show the count => 1 accepted',
      measured(
        [
          'const count = [true, false].filter(Boolean).length;',
          "const result = { count, message: count + ' accepted' };",
          "const { strict: assert } = await import('node:assert');",
          "assert.equal(result.count, 1); assert.equal(result.message, '1 accepted');",
          'appendFileSync(process.env.TEMRAX_PROOF, ' + pair + ');',
        ].join('\n'),
      ),
    );
    const { deliver } = deliveries(at);
    if (literal) {
      const { answer } = await deliver();
      assert.equal(answer.reason, 'proof_missing', JSON.stringify(answer));
      assert.match(answer.message, /item-count, summary-text/u);
      assert.deepEqual(at.service.advances(), []);
    }
    const { answer } = await deliver();
    assert.equal(answer.outcome, 'merged', JSON.stringify(answer));
    assert.equal(answer.proof.state, literal ? 'open' : 'verified');
    assert.deepEqual(
      answer.proof.criteria.map((item: { reason: string | null }) => item.reason),
      literal ? ['fixed_value', 'fixed_value'] : [null, null],
    );
  }
});

test('unreadable, conflicting, reserved and missing results share one stop and one repair list', async (t) => {
  const at = await setup(t, 'command', false, {
    configText: JSON.stringify(
      configuration([
        command({
          name: 'audit',
          args: ['--test', '--test-reporter=junit', 'test/a.test.mjs'],
          reports: 'stdout',
        }),
      ]),
    ),
    files: VERIFIED_PROJECT,
  });
  commit(
    at.world.work,
    [
      'Criterion Bad: missing arrow',
      'Criterion balance: x => 1',
      'Criterion balance: x => 2',
      'Criterion audit: complete => yes',
      stock,
    ].join('\n'),
  );
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 1, JSON.stringify(answer));
  assert.equal(answer.reason, 'criteria_unreadable');
  assert.match(
    answer.message,
    /Temrax cannot use 3 criterion lines; see "unreadable"\. No test reports a value for: units-after \(expected "2"\)\./u,
  );
  assert.equal(answer.unreadable.length, 3);
  assert.equal(answer.unreadable[0].line, 'Criterion Bad: missing arrow');
  assert.match(answer.next[0], /Criterion line-[a-f0-9]{8} dropped: written again as <name>/u);
  assert.ok(answer.next[0].includes('Criterion balance: <request> => <value>'));
  assert.ok(answer.next[0].includes('Criterion audit dropped: written again as <another name>'));
  assert.ok(answer.next[1].includes("await t.test('units-after=' + String(count), () => {});"));
  assert.equal(
    answer.next.at(-1),
    'Commit, push and run "temrax deliver" again. Temrax compares both values as text: 107.7 is not 107.70.',
  );
  assert.match(answer.note, /named later/u);
  assert.match(answer.without, /Criterion <name> open: <reason>/u);
  assert.deepEqual(at.service.advances(), []);
});

test('a missing proof stops before the local merge and the publication of a refreshed branch', async (t) => {
  const { world, row, ref, run, current, pushes, service } = await example(t);
  const head = commit(world.work, stock);
  row.head = head;
  git(world.work, ['push', '--quiet', world.bare, head + ':' + ref]);
  assert.equal(await run(), 1, JSON.stringify(world.last()));
  assert.equal(world.last().reason, 'proof_missing');
  assert.equal(current(), head);
  assert.equal(world.tip(ref), head);
  assert.deepEqual(pushes, []);
  assert.deepEqual(service.advances(), []);
});
