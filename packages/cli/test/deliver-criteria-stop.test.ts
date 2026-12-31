import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

test('a fixed report after naming shares the second stop and cannot prove a landing', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  const { work } = at.world;
  assert.equal((await deliver()).answer.reason, 'criteria_missing');
  commit(work, stock, measured("await t.test('units-after=2', () => {});"));
  const second = await deliver();
  assert.equal(second.exit, 1, JSON.stringify(second.answer));
  assert.equal(second.answer.reason, 'proof_missing');
  assert.equal(
    second.answer.message,
    'Nothing was tested or merged yet. The test writes the expected text itself for: units-after. This is the only stop for criteria on this branch on this computer.',
  );
  assert.ok(second.answer.next[0].includes("await t.test('units-after=' + String(count)"));
  assert.deepEqual(at.service.advances(), []);
  const ignored = await deliver();
  assert.equal(ignored.exit, 0, JSON.stringify(ignored.answer));
  assert.equal(ignored.answer.outcome, 'merged');
  assert.equal(ignored.answer.proof.state, 'open');
  assert.equal(ignored.answer.proof.criteria[0].reason, 'fixed_value');
  assert.equal(ignored.answer.proof.criteria[0].by, null);
  assert.match(
    ignored.answer.message,
    /The test writes the expected text itself for: units-after\./u,
  );
  assert.equal(at.service.advances().length, 1);
});

test('a fixed report after a missing one stays open without a second reporting stop', async (t) => {
  const at = await setup(t);
  const { deliver } = deliveries(at);
  commit(at.world.work, stock, measured(''));
  assert.equal((await deliver()).answer.reason, 'proof_missing');
  commit(at.world.work, 'Add a literal', measured("await t.test('units-after=2', () => {});"));
  const { exit, answer } = await deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.criteria[0].reason, 'fixed_value');
});

test('naming and reporting a result together after the invitation needs no other stop', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  assert.equal((await deliver()).answer.reason, 'criteria_missing');
  commit(at.world.work, stock, measured(countedStock));
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'verified');
});

test('landing clears the history, naming and criteria reminders for the branch', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  const { base, work, host } = at.world;
  const cut = commit(work, 'Adjust stock', measured("console.log('units-after=' + (5 - 3));"));
  const merge = git(work, [
    'commit-tree',
    'HEAD^{tree}',
    '-p',
    cut,
    '-p',
    base,
    '-m',
    'Merge main',
  ]);
  git(work, ['update-ref', 'HEAD', merge]);
  const boundary = join(work, '.git', 'shallow');
  writeFileSync(boundary, cut + '\n');
  const early = await deliver();
  assert.equal(early.answer.reason, 'criteria_unreadable');
  assert.match(early.answer.next[0], /git fetch --unshallow/u);
  assert.match(early.answer.next[1], /^If no commit in the full history names/u);
  assert.match(early.answer.next[2], /node --test/u);
  assert.match(
    early.answer.message,
    /only stop for missing history and unnamed results on this branch/u,
  );
  unlinkSync(boundary);
  commit(work, stock);
  const after = await deliver();
  assert.equal(after.answer.reason, 'proof_missing', JSON.stringify(after.answer));
  assert.match(after.answer.message, /^The tests passed\./u);
  const notes = join(host.home, '.temrax', 'state', 'verify', 'criteria');
  assert.deepEqual(at.service.advances(), []);
  assert.equal((await deliver()).answer.outcome, 'merged');
  assert.deepEqual(readdirSync(notes), []);
});

test('new instructions stop once on each branch, then an unnamed change lands with proof open', async (t) => {
  const at = await withInstructions(t);
  const { work, host } = at.world;
  const { deliver } = deliveries(at);
  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'criteria_missing');
  assert.equal(
    first.answer.message,
    'Nothing was tested or merged yet. No commit of this branch names the results the user asked for, so Temrax cannot tell whether the change delivers them. This is the only stop for unnamed results on this branch on this computer.',
  );
  assert.ok(
    first.answer.next[0].includes(
      'Copy a message or number the user gave exactly as written. Write the short value itself, not a sentence: Temrax compares it as text.',
    ),
  );
  assert.match(
    first.answer.next[0],
    /Criterion total-with-tax: an order of 100 with 7.7 % tax => 107.70/u,
  );
  assert.ok(
    first.answer.next[0].includes('Two results in one sentence of the request get two lines.'),
  );
  assert.ok(
    first.answer.next[0].includes(
      'Criterion empty-order: an order without items is refused with this message => Order is empty',
    ),
  );
  const folder = join(host.home, '.temrax', 'state', 'verify', 'criteria');
  const [note] = readdirSync(folder);
  assert.match(note!, /^[a-f0-9]{64}$/u);
  const time = readFileSync(join(folder, note!), 'utf8');
  assert.equal(new Date(time).toISOString(), time);
  git(work, ['branch', '-m', 'feature/second']);
  at.row.branch = 'feature/second';
  const other = await deliveries({
    ...at,
    target: { ...at.target, branch: at.row.branch },
    hostFor: (rows) => {
      const host = at.hostFor(rows);
      return {
        ...host,
        github: (gh) => ({
          run: (args, input, limit) =>
            host.github!(gh).run(
              args.map((arg) => arg.replace('feature%2Fsecond', 'feature%2Ffirst')),
              input,
              limit,
            ),
        }),
      };
    },
  }).deliver();
  assert.equal(other.answer.reason, 'criteria_missing');
  assert.equal(readdirSync(folder).length, 2);
  git(work, ['branch', '-m', 'feature/first']);
  at.row.branch = 'feature/first';
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.ok(second.answer.message.startsWith('Checks passed, proof open: no result was named. '));
  assert.equal(readdirSync(folder).length, 1);
});

test('an unwritable note cannot trap the branch', async (t) => {
  const at = await setup(t);
  const folder = join(at.world.host.home, '.temrax', 'state', 'verify');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'criteria'), 'occupied');
  commit(at.world.work, stock);
  const { exit, answer } = await deliveries(at).deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.equal(readFileSync(join(folder, 'criteria'), 'utf8'), 'occupied');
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
