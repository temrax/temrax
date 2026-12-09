// `temrax gate queue-run` end to end, without records that need a view: a remote repository given by
// its full path holds main at B, the pull request head H, the group commit Q and the published
// records; the wrapper's checkout holds B and Q but not H; GitHub answers the queue read with
// recorded answers through the host's seam. The command fetches H and the records into a repository
// of its own, judges, writes its output line, its files, and removes its repository again. No helper
// starts and nothing reaches the network. Repositories, records and entries are invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { governanceRecordDigest, parseGovernanceRecord } from '@temrax/schema/governance';
import { GATE_QUEUE_RUN_OPTIONS } from '../src/gate-queue-run.ts';
import { EXIT } from '../src/outcome.ts';
import { run } from '../src/cli.ts';
import { queueAnswer, entry } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import { git, PULL, queueWorld } from './support/queue-run-world.ts';

test('no option of gate queue-run answers for a check: there is no force switch', () => {
  assert.deepEqual(Object.keys(GATE_QUEUE_RUN_OPTIONS).sort(), [
    '--attempt',
    '--base',
    '--enforcing',
    '--gh',
    '--git',
    '--group',
    '--out',
    '--remote',
    '--repository',
    '--repository-name',
    '--run',
  ]);
});

test('a current group is judged from the fetched records: one line, its file, the report and the decision', async (t) => {
  const q = await queueWorld(t);
  const { host, github } = q.hostWith(() => q.current());
  assert.equal(await run(q.args(), host), EXIT.domainBlocked);
  const line = q.last();
  assert.equal(line.command, 'gate');
  assert.equal(line.subcommand, 'queue-run');
  assert.equal(line.outcome, 'blocked');
  assert.deepEqual(line.run, { id: 48283980645, attempt: 1 });
  assert.equal(line.pullRequest, PULL);
  assert.equal(line.head, q.head);
  assert.deepEqual(line.tree, { group: q.tree, merge: q.tree });
  assert.deepEqual(line.reasons, []);
  assert.equal(line.contract, q.contract);
  assert.equal(line.decision.decision, 'would-block');
  assert.deepEqual(
    line.decision.reasons.map((reason: any) => [reason.code, reason.role]),
    [
      ['assignment_missing', 'review'],
      ['assignment_missing', 'second-review'],
      ['verify_missing', null],
    ],
  );
  assert.deepEqual(line.content, { kind: 'product', rule: [], product: ['src/a.ts'] });
  assert.equal(line.records.recorded.kind, 'record-tips');
  assert.deepEqual(
    line.records.recorded.tips.map((tip: any) => tip.ref),
    ['refs/temrax/choices', 'refs/temrax/contracts'],
  );
  // Two queue reads: the first, and the one right before the result.
  assert.equal(github.calls.length, 2);
  // The files: the same line, the report, the decision record named by its digest.
  assert.equal(readFileSync(join(q.out, 'queue-run.json'), 'utf8'), `${q.world.lines.at(-1)}\n`);
  const report = readFileSync(join(q.out, 'report.md'), 'utf8');
  assert.match(report, /^# Queue run of the gate: blocked$/mu);
  assert.match(report, /^# Gate decision: would block$/mu);
  const decision = parseGovernanceRecord(
    readFileSync(join(q.out, 'decision.json'), 'utf8'),
    'gate-decision',
  );
  assert.equal(governanceRecordDigest(decision), line.decision.digest);
  assert.equal(decision.subject.tree, q.tree);
  // H came from the remote into the run's own repository; the checkout was only read, and the
  // run's repository is gone.
  assert.throws(() => git(q.checkout, ['cat-file', '-e', `${q.head}^{commit}`]));
  assert.equal(git(q.checkout, ['for-each-ref', 'refs/temrax/']), '');
  assert.deepEqual(q.runsLeft(), []);
});

test('a stale or unreadable entry reports nothing: exit 2, no decision file; the twin above is judged', async (t) => {
  const q = await queueWorld(t);
  const stale = q.hostWith(() => ok(queueAnswer([], q.base)));
  assert.equal(await run(q.args(), stale.host), EXIT.jobBlocked);
  const line = q.last();
  assert.equal(line.outcome, 'void');
  assert.equal(line.decision, null);
  assert.deepEqual(line.reasons, [
    { code: 'entry_stale', detail: { read: 'first', reason: 'entry_missing' } },
  ]);
  assert.ok(!existsSync(join(q.out, 'decision.json')));
  assert.match(readFileSync(join(q.out, 'report.md'), 'utf8'), /^No decision is reported\.$/mu);
  assert.equal(stale.github.calls.length, 1);

  const out = join(q.world.root, 'out-2');
  const failing = q.hostWith(() => ({ exit: 1, stdout: '' }));
  assert.equal(await run(q.args({ '--out': out }), failing.host), EXIT.jobBlocked);
  assert.deepEqual(q.last().reasons, [
    { code: 'entry_unreadable', detail: { read: 'first', code: 'platform_unavailable' } },
  ]);
  // A head pushed before the second read: the decision is withheld.
  const moved = q.hostWith((count) =>
    count === 1
      ? q.current()
      : ok(
          queueAnswer(
            [
              entry({
                group: { commit: q.group, parents: [q.base] },
                base: q.base,
                pull: { number: PULL, head: 'b'.repeat(40) },
              }),
            ],
            q.base,
          ),
        ),
  );
  assert.equal(
    await run(q.args({ '--out': join(q.world.root, 'out-3') }), moved.host),
    EXIT.jobBlocked,
  );
  assert.equal(q.last().decision, null);
  assert.deepEqual(q.last().reasons, [
    { code: 'entry_stale', detail: { read: 'last', reason: 'head_moved' } },
  ]);
  assert.deepEqual(q.runsLeft(), []);
});

test('every malformed option is refused before anything is read or created', async (t) => {
  const q = await queueWorld(t);
  const { host, github } = q.hostWith(() => q.current());
  const filled = join(q.world.root, 'filled');
  mkdirSync(filled);
  writeFileSync(join(filled, 'left.txt'), 'left over\n');
  const cases: [Readonly<Record<string, string>>, readonly string[]][] = [
    [{ '--base': q.base.slice(0, 12) }, []],
    [{ '--group': q.group.toUpperCase() }, []],
    [{ '--run': '0' }, []],
    [{ '--attempt': 'one' }, []],
    [{ '--remote': 'http://example.invalid/repository' }, []],
    // A URL with a user and password, built at run time so that no file holds one.
    [{ '--remote': ['https://user:secret', 'example.invalid/repository'].join('@') }, []],
    [{ '--out': filled }, []],
    [{ '--repository': join(q.world.root, 'no-repository') }, []],
    [{ '--repository-name': 'no name' }, []],
    [{}, ['--enforcing', '../scripts/']],
    [{}, ['--enforcing', 'scripts//ci/']],
    [{}, ['--enforcing', '/scripts/ci/']],
    [{}, ['--enforcing', 'scripts/ci/']],
    [{}, ['--green', 'a'.repeat(64)]],
    [{}, ['--contract', q.remote]],
  ];
  for (const [fields, extra] of cases) {
    assert.equal(
      await run(q.args(fields, extra), host),
      EXIT.refused,
      JSON.stringify([fields, extra]),
    );
  }
  assert.equal(github.calls.length, 0);
  assert.deepEqual(q.runsLeft(), []);
  assert.ok(!existsSync(q.out));
});
