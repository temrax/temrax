// `temrax gate queue-run` end to end, without records that need a view: a remote repository given by
// its full path holds main at B, the pull request head H, the group commit Q and the published
// records, and the command fetches Q, H and the records from it; GitHub answers the queue read with
// recorded answers through the host's seam. The command fetches H and the records into a repository
// of its own, judges, writes its output line, its files, and removes its repository again. No helper
// starts and nothing reaches the network. Repositories, records and entries are invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  // The stage 1b options name P's plan, the workflow and the pin; a wrong one binds no V, so
  // verify stays missing.
  assert.deepEqual(Object.keys(GATE_QUEUE_RUN_OPTIONS).sort(), [
    '--attempt',
    '--base',
    '--enforcing',
    '--gh',
    '--git',
    '--group',
    '--history-out',
    '--out',
    '--part-digest',
    '--pin-commit',
    '--pin-tag',
    '--plan-digest',
    '--remote',
    '--repository-name',
    '--run',
    '--workflow-ref',
    '--workflow-sha',
  ]);
});

test('the options of G’s judgement of V come all together, each in its form', async (t) => {
  const q = await queueWorld(t);
  const { host } = q.hostWith(() => q.current());
  const stage1b = {
    '--plan-digest': 'a'.repeat(64),
    '--workflow-ref': 'example-org/example-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    '--workflow-sha': q.base,
    '--pin-tag': 'pin-12',
    '--pin-commit': q.base,
    '--history-out': join(q.world.root, 'history'),
  };
  for (const fields of [
    { '--workflow-ref': stage1b['--workflow-ref'] },
    { ...stage1b, '--plan-digest': 'not-a-digest' },
    { ...stage1b, '--pin-tag': 'v12' },
    { ...stage1b, '--part-digest': '2:' + stage1b['--plan-digest'] },
    { ...stage1b, '--workflow-sha': 'abc' },
  ]) {
    assert.equal(await run(q.args(fields), host), EXIT.refused, JSON.stringify(fields));
    assert.equal(q.last().refusal, 'invalid_option');
  }
  const { '--pin-commit': _left, ...partial } = stage1b;
  assert.equal(await run(q.args(partial), host), EXIT.refused);
  assert.equal(q.runsLeft().length, 0);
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
  // Nothing was written to the remote, and the run's own repository is gone.
  assert.equal(git(q.remote, ['for-each-ref', 'refs/temrax/decisions']), '');
  assert.deepEqual(q.runsLeft(), []);
  // The output folder is published whole: a second run to the same path is refused.
  assert.equal(await run(q.args(), host), EXIT.refused);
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
  const empty = join(q.world.root, 'empty');
  mkdirSync(empty);
  const cases: [Readonly<Record<string, string>>, readonly string[]][] = [
    [{ '--base': q.base.slice(0, 12) }, []],
    [{ '--group': q.group.toUpperCase() }, []],
    [{ '--run': '0' }, []],
    [{ '--attempt': 'one' }, []],
    [{ '--remote': 'http://example.invalid/repository' }, []],
    // A URL with a user and password, built at run time so that no file holds one.
    [{ '--remote': ['https://user:secret', 'example.invalid/repository'].join('@') }, []],
    [{ '--out': filled }, []],
    // The output folder must not exist yet, not even empty.
    [{ '--out': empty }, []],
    // The command reads no other repository: the option is gone.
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

test('a failure after the run created its folder removes it; a failed publication leaves no output', async (t) => {
  const q = await queueWorld(t);
  const { host } = q.hostWith(() => q.current());
  // Git that cannot start: the run's own repository is never made, and its folder goes.
  const noGit = join(q.world.root, 'no-git', process.platform === 'win32' ? 'git.exe' : 'git');
  assert.equal(await run(q.args({ '--git': noGit }), host), EXIT.refused);
  assert.deepEqual(q.runsLeft(), []);
  assert.ok(!existsSync(q.out));
  // An output path below a file: the publication fails after the judgement, and nothing at the
  // path or beside it claims an outcome.
  const blocker = join(q.world.root, 'a-file');
  writeFileSync(blocker, 'not a folder\n');
  const out = join(blocker, 'out');
  const lines = q.world.lines.length;
  assert.equal(await run(q.args({ '--out': out }), host), EXIT.failed);
  assert.ok(!existsSync(out));
  assert.deepEqual(
    readdirSync(q.world.root).filter((name) => name.startsWith('.queue-run-')),
    [],
  );
  assert.ok(q.world.lines.slice(lines).every((line) => !line.includes('"subcommand":"queue-run"')));
  assert.deepEqual(q.runsLeft(), []);
});

test('T8: gate queue-run reads the merge queue of default branch develop, and blocks entry_missing when absent there', async (t) => {
  const q = await queueWorld(t);
  const developEntry = ok(
    queueAnswer(
      [
        entry({
          group: { commit: q.group, parents: [q.base] },
          base: q.base,
          pull: { number: PULL, head: q.head },
        }),
      ],
      q.base,
      false,
      'develop',
    ),
  );
  const { host: devHost, github: devGithub } = q.hostWith(() => developEntry);
  const devOut = join(q.world.root, 'dev-out');
  assert.equal(await run(q.args({ '--out': devOut }), devHost), EXIT.domainBlocked);
  const devLine = q.last();
  assert.equal(devLine.outcome, 'blocked', JSON.stringify(devLine));
  assert.equal(devLine.pullRequest, PULL);
  assert.equal(devLine.head, q.head);
  assert.equal(devGithub.calls.length, 2);

  // Twin: default branch is develop, and its queue holds no matching entry (entry only in main's queue).
  const emptyDevelop = ok(queueAnswer([], q.base, false, 'develop'));
  const { host: missingHost } = q.hostWith(() => emptyDevelop);
  const missingOut = join(q.world.root, 'missing-out');
  assert.equal(await run(q.args({ '--out': missingOut }), missingHost), EXIT.jobBlocked);
  const missingLine = q.last();
  assert.equal(missingLine.outcome, 'void', JSON.stringify(missingLine));
  assert.equal(missingLine.entry.first.reason, 'entry_missing');
});
