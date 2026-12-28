import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  changedGroups,
  checkKnownCommits,
  checkProcessGroups,
  DECISION_STORE,
  GitReadFailure,
  processChanges,
  readDecisions,
  readMainLine,
  readProcessHistory,
  readProcessState,
  readReportHistory,
} from '../src/index.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';

const groups = { rules: ['RULES.md', 'rules'], prices: ['prices.json'], roles: ['roles'] };
const head = (folder: string) => git(folder, null, 'rev-parse', 'HEAD').trim();
const blob = (folder: string, path: string) =>
  git(folder, null, 'rev-parse', `HEAD:${path}`).trim();

test('a process fingerprint covers exactly the files of its group, by path and object id', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-01T01:00:00Z', 'RULES.md', 'rule one\n', 'toy rules');
  repo.write('2026-01-01T01:01:00Z', 'rules/extra.md', 'rule two\n', 'toy extra rule');
  repo.write(
    '2026-01-01T01:02:00Z',
    'rules-other.md',
    'not a rule\n',
    'a neighbour, not below rules/',
  );
  repo.write('2026-01-01T01:03:00Z', 'prices.json', '{}\n', 'toy prices');
  const before = await readProcessState(repo.repository, head(repo.repository), groups);
  // By hand: SHA-256 over the sorted lines `path NUL object id LF` of the group's files.
  const expected = createHash('sha256')
    .update(
      `RULES.md\0${blob(repo.repository, 'RULES.md')}\nrules/extra.md\0${blob(repo.repository, 'rules/extra.md')}\n`,
    )
    .digest('hex');
  assert.equal(before.groups.rules, expected);
  // A group without a file has no fingerprint, never an empty one.
  assert.equal(before.groups.roles, null);
  // Only the changed group changes.
  repo.write('2026-01-01T02:00:00Z', 'rules/extra.md', 'rule two, amended\n', 'toy rule change');
  repo.write('2026-01-01T02:01:00Z', 'README.md', 'toy, amended\n', 'a change outside every group');
  const after = await readProcessState(repo.repository, head(repo.repository), groups);
  assert.deepEqual(changedGroups(before, after), ['rules']);
  assert.deepEqual(changedGroups(after, after), []);
});

test('process groups are settings with names and repository paths of a closed form', () => {
  assert.deepEqual(checkProcessGroups(groups), groups);
  for (const broken of [
    null,
    [],
    {},
    { Rules: ['RULES.md'] },
    { rules: [] },
    { rules: 'RULES.md' },
    { rules: ['/etc/passwd'] },
    { rules: ['../outside'] },
    { rules: ['docs/../outside'] },
    { rules: ['docs\\rules'] },
    { rules: ['docs/'] },
    { rules: [7] },
  ])
    assert.throws(() => checkProcessGroups(broken), TypeError, JSON.stringify(broken));
  assert.throws(
    () =>
      changedGroups(
        { commit: 'a', groups: { rules: null } },
        { commit: 'b', groups: { prices: null } },
      ),
    TypeError,
  );
});

test('a commit id of another form is refused before Git runs', async (t) => {
  const repo = toy(t);
  await assert.rejects(readProcessState(repo.repository, 'HEAD', groups), TypeError);
  await assert.rejects(readProcessState(repo.repository, '--output=x', groups), TypeError);
});

test('first-parent sizes and process states agree with independent readings of the landed trees', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-01T01:00:00Z', 'rules/first', 'one\ntwo\n', 'toy rules');
  const base = head(repo.repository);
  repo.write('2026-01-01T02:00:00Z', 'rules/first', 'two\nthree\nfour\n', 'change rules');
  repo.write('2026-01-01T03:00:00Z', 'picture', 'binary\0example', 'add binary');
  git(repo.repository, null, 'rm', 'rules/first');
  git(repo.repository, '2026-01-01T04:00:00Z', 'commit', '-m', 'remove rules');
  git(repo.repository, '2026-01-01T05:00:00Z', 'commit', '--allow-empty', '-m', 'empty');
  const tip = head(repo.repository);
  repo.write('2026-01-01T06:00:00Z', 'rules/last', 'later\n', 'after the last delivery');
  const history = await readProcessHistory(repo.repository, { base, tip }, groups);
  assert.equal(history[0]!.commit, base);
  assert.equal(history.at(-1)!.commit, tip);
  assert.deepEqual(
    history.map((item) => item.size),
    [
      null,
      { files: 1, additions: 2, deletions: 1 },
      { files: 1, additions: null, deletions: null },
      { files: 1, additions: 0, deletions: 3 },
      { files: 0, additions: 0, deletions: 0 },
    ],
  );
  for (const item of history)
    assert.deepEqual(
      item.groups,
      (await readProcessState(repo.repository, item.commit, groups)).groups,
    );
  await assert.rejects(
    readProcessHistory(repo.repository, { base, tip: '--all' }, groups),
    TypeError,
  );
  await assert.rejects(
    readProcessHistory(repo.repository, { base: tip, tip: base }, groups),
    GitReadFailure,
  );
  const boundary = await readProcessHistory(repo.repository, { base, tip: base }, groups);
  assert.deepEqual(boundary, [history[0]]);
});

test('a merge brings in the side branch once, against the first parent only', async (t) => {
  const repo = toy(t);
  const base = head(repo.repository);
  const branch = repo.worktree('side', 'toy/side', '2026-01-01T01:00:00Z');
  repo.commitIn(branch, '2026-01-01T01:01:00Z', 'rules/a', 'new\nrule\n', 'add rule');
  repo.write('2026-01-01T01:02:00Z', 'other', 'changed\n', 'advance main');
  git(repo.repository, '2026-01-01T01:03:00Z', 'merge', '--no-ff', 'toy/side', '-m', 'land');
  const history = await readProcessHistory(
    repo.repository,
    { base, tip: head(repo.repository) },
    groups,
  );
  assert.equal(history.length, 3);
  assert.deepEqual(history[2]!.size, { files: 1, additions: 2, deletions: 0 });
  assert.deepEqual(
    history[2]!.groups,
    (await readProcessState(repo.repository, head(repo.repository), groups)).groups,
  );
  const { landings, merges } = await readMainLine(repo.repository, {
    main: MAIN,
    idPattern: ID_PATTERN,
  });
  assert.equal(merges.length, 0);
  assert.equal(landings.length, 1);
  const changes = processChanges(history, landings, {
    stream: 'operational',
    observedAt: '2026-01-02T00:00:00Z',
  });
  assert.deepEqual(
    changes.map((item) => item.payload),
    [
      {
        span: head(repo.repository),
        phase: 'rules',
        edge: 'start',
        activity: 'work',
        waitReason: null,
      },
    ],
  );
});

test('readDecisions distinguishes genuine absent store from a timed-out read, and readReportHistory signals timeout', async (t) => {
  const repo = toy(t);
  const base = head(repo.repository);
  const branch = repo.worktree('feat', 'toy/feat', '2026-01-01T01:00:00Z');
  repo.commitIn(branch, '2026-01-01T01:01:00Z', 'rules/a', 'new\n', 'add rule');
  git(
    repo.repository,
    '2026-01-01T01:02:00Z',
    'merge',
    '--no-ff',
    'toy/feat',
    '-m',
    'TOY.1 land (#1)',
  );

  // 1. Genuine absent decision store: 0 decisions, no timedOut or incomplete flags — even if a
  // nested child ref like refs/temrax/decisions/archive exists under the same prefix.
  const missing = await readDecisions(repo.repository, () => null);
  assert.deepEqual(missing, { decisions: [], refused: 0 });
  git(repo.repository, null, 'update-ref', `${DECISION_STORE}/archive`, base);
  const childOnly = await readDecisions(repo.repository, () => null);
  assert.deepEqual(childOnly, { decisions: [], refused: 0 });
  git(repo.repository, null, 'update-ref', '-d', `${DECISION_STORE}/archive`);

  // 2. Existing decision store: real successful read, non-timeout failure, and deterministic timeout.
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-decision-store-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const payload = JSON.stringify({ head: base, pullRequest: 1 });
  const digest = createHash('sha256').update(payload, 'utf8').digest('hex');
  const payloadFile = join(scratch, digest);
  writeFileSync(payloadFile, payload, 'utf8');
  const blobId = git(repo.repository, null, 'hash-object', '-w', payloadFile).trim();
  git(repo.repository, null, 'read-tree', '--empty');
  git(repo.repository, null, 'update-index', '--add', '--cacheinfo', `100644,${blobId},${digest}`);
  const storeTree = git(repo.repository, null, 'write-tree').trim();
  git(repo.repository, null, 'read-tree', 'HEAD');
  const storeCommit = git(
    repo.repository,
    '2026-01-01T01:03:00Z',
    'commit-tree',
    storeTree,
    '-m',
    'record decision',
  ).trim();
  git(repo.repository, null, 'update-ref', DECISION_STORE, storeCommit);

  // 2a. Valid twin: real decision store reads cleanly with 0 gaps and populates raw entries.
  const reader = (text: string) => {
    const parsed = JSON.parse(text) as { head: string; pullRequest: number };
    return { head: parsed.head, pullRequest: parsed.pullRequest, merge: null };
  };
  const loaded = await readDecisions(repo.repository, reader);
  assert.equal(loaded.timedOut, undefined);
  assert.equal(loaded.incomplete, undefined);
  assert.equal(loaded.decisions.length, 1);
  assert.equal(loaded.decisions[0]?.digest, digest);
  assert.equal(loaded.decisions[0]?.decidedAt, '2026-01-01T01:03:00.000Z');
  assert.equal(loaded.raw?.length, 1);

  // 2b. Non-timeout failure on existing store: targeted record-additions child exits 128;
  // storeRefExists still runs real Git -> incomplete is true, timedOut is NOT set.
  const realExecFile = childProcess.execFile;
  const interceptLog = (script: string) =>
    t.mock.method(childProcess, 'execFile', ((
      ...call: Parameters<typeof childProcess.execFile>
    ) => {
      const [program, args, opts, cb] = call;
      if (Array.isArray(args) && args.includes('log'))
        return realExecFile(process.execPath, ['-e', script], opts as never, cb as never);
      return realExecFile(program, args as never, opts as never, cb as never);
    }) as typeof childProcess.execFile);
  const failMock = interceptLog('process.exit(128)');
  let nonTimeout;
  try {
    nonTimeout = await readDecisions(repo.repository, reader);
  } finally {
    failMock.mock.restore();
  }
  assert.equal(nonTimeout.incomplete, true);
  assert.equal(nonTimeout.timedOut, undefined);

  // 2c. Deterministic timeout at the Git boundary (both POSIX and Windows): real sleeping child
  // (10 s) killed by execFile's real 50 ms SIGKILL timeout -> both timedOut and incomplete are true.
  const hangMock = interceptLog('setTimeout(() => {}, 10_000)');
  let timedOut;
  try {
    timedOut = await readDecisions(repo.repository, reader, { timeoutMs: 50 });
  } finally {
    hangMock.mock.restore();
  }
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.incomplete, true);

  // 3. readReportHistory: normal budget succeeds; expired 0 ms budget reports incomplete & timedOut.
  const line = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const ok = await readReportHistory(repo.repository, line, groups);
  assert.equal(ok.incomplete, false);
  assert.equal(ok.timedOut, false);
  const expired = await readReportHistory(repo.repository, line, groups, 0);
  assert.equal(expired.incomplete, true);
  assert.equal(expired.timedOut, true);

  // 4. checkKnownCommits distinguishes confirmed absence from failed batch + failed single reads.
  const absentSha = 'f'.repeat(40);
  const presentCheck = await checkKnownCommits(repo.repository, [base, absentSha]);
  assert.equal(presentCheck.known.has(base), true);
  assert.equal(presentCheck.known.has(absentSha), false);
  assert.equal(presentCheck.unchecked.size, 0);
  const notARepo = mkdtempSync(join(tmpdir(), 'temrax-not-a-repo-'));
  t.after(() => rmSync(notARepo, { recursive: true, force: true }));
  const failedCheck = await checkKnownCommits(notARepo, [base, absentSha]);
  assert.equal(failedCheck.known.size, 0);
  assert.deepEqual([...failedCheck.unchecked].sort(), [base, absentSha].sort());
});
