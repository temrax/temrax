import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { commit, deliveries, measured, stock } from './support/criteria.ts';
import { example } from './support/deliver-main.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { command, configuration } from './support/test-command.ts';

function withInstructions(t: TestContext) {
  return setup(t, 'pass', false, {
    configText: JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    files: {
      ...VERIFIED_PROJECT,
      'AGENTS.md': 'Use `Criterion <name>: <request> => <value>` here.\n',
    },
  });
}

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

test('naming and reporting a result together after the invitation needs no other stop', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  assert.equal((await deliver()).answer.reason, 'criteria_missing');
  commit(at.world.work, stock, measured("await t.test('units-after=2', () => {});"));
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'verified');
});

test('landing clears the history, naming and criteria reminders for the branch', async (t) => {
  const at = await withInstructions(t);
  const { deliver } = deliveries(at);
  const { base, work, host } = at.world;
  const cut = commit(work, 'Adjust stock', measured("console.log('units-after=' + 2);"));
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
  assert.match(
    first.answer.next[0],
    /Criterion total-with-tax: an order of 100 with 7.7 % tax => 107.70/u,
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
    /Temrax cannot use 3 criterion lines; see "unreadable"\. No test reports a value for: units-after\./u,
  );
  assert.equal(answer.unreadable.length, 3);
  assert.equal(answer.unreadable[0].line, 'Criterion Bad: missing arrow');
  assert.match(answer.next[0], /Criterion line-[a-f0-9]{8} dropped: written again as <name>/u);
  assert.ok(answer.next[0].includes('Criterion balance: <request> => <value>'));
  assert.ok(answer.next[0].includes('Criterion audit dropped: written again as <another name>'));
  assert.ok(answer.next[1].includes("await t.test('units-after=' + total.toFixed(2), () => {});"));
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
