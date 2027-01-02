import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

test('readReportHistory follows the landed line across fast-forward merges of main and multi-commit branches', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-01T00:00:00Z', 'README.md', 'seed\n', 'seed');
  const base = head(repo.repository);
  const treeOf = (commit: string) =>
    git(repo.repository, null, 'rev-parse', `${commit}^{tree}`).trim();
  const decisions = [];

  // Branch A and branch B both start from base.
  const wtA = repo.worktree('a', 'toy/a', '2026-01-01T01:00:00Z');
  const wtB = repo.worktree('b', 'toy/b', '2026-01-01T01:00:00Z');

  // Delivery A: 2 files, +4/-0 (changes rules group).
  repo.commitIn(wtA, '2026-01-01T01:01:00Z', 'rules/a', 'one\ntwo\nthree\n', 'add rules a');
  repo.commitIn(wtA, '2026-01-01T01:02:00Z', 'a.txt', 'alpha\n', 'add a');
  const commitA = head(wtA);
  git(repo.repository, null, 'merge', '--ff-only', 'toy/a');
  decisions.push({
    digest: '1'.repeat(64),
    head: commitA,
    pullRequest: 1,
    decidedAt: '2026-01-01T01:03:00.000Z',
    merge: { base, tree: treeOf(commitA), verify: 'a'.repeat(64), reviewed: false },
  });

  // Delivery B: 2 files, +3/-0 (changes prices group), merges main into branch (so commitA is parent 2),
  // then fast-forwards main onto the merge commit.
  repo.commitIn(wtB, '2026-01-01T01:04:00Z', 'prices.json', '{"a":1}\n', 'add prices');
  repo.commitIn(wtB, '2026-01-01T01:05:00Z', 'b.txt', 'beta1\nbeta2\n', 'add b');
  git(wtB, '2026-01-01T01:06:00Z', 'merge', '--no-edit', 'main');
  const commitB = head(wtB);
  git(repo.repository, null, 'merge', '--ff-only', 'toy/b');
  decisions.push({
    digest: '2'.repeat(64),
    head: commitB,
    pullRequest: 2,
    decidedAt: '2026-01-01T01:07:00.000Z',
    merge: { base: commitA, tree: treeOf(commitB), verify: 'b'.repeat(64), reviewed: false },
  });

  // Delivery C: 2-commit fast-forward branch (combined diff against commitB: 2 files, +8/-1).
  const wtC = repo.worktree('c', 'toy/c', '2026-01-01T01:08:00Z');
  repo.commitIn(wtC, '2026-01-01T01:09:00Z', 'c.txt', '1\n2\n3\n4\n5\n', 'add c');
  repo.commitIn(wtC, '2026-01-01T01:10:00Z', 'rules/a', 'one\ntwo\nfour\nfive\n', 'edit rules a');
  repo.commitIn(wtC, '2026-01-01T01:11:00Z', 'c.txt', '1\n2\n3\n4\n5\n6\n', 'amend c');
  const commitC = head(wtC);
  git(repo.repository, null, 'merge', '--ff-only', 'toy/c');
  decisions.push({
    digest: '3'.repeat(64),
    head: commitC,
    pullRequest: 3,
    decidedAt: '2026-01-01T01:12:00.000Z',
    merge: { base: commitB, tree: treeOf(commitC), verify: 'c'.repeat(64), reviewed: false },
  });

  // Delivery D: empty commit fast-forward (0 files, +0/-0).
  git(repo.repository, '2026-01-01T01:13:00Z', 'commit', '--allow-empty', '-m', 'empty delivery');
  const commitD = head(repo.repository);
  decisions.push({
    digest: '4'.repeat(64),
    head: commitD,
    pullRequest: 4,
    decidedAt: '2026-01-01T01:14:00.000Z',
    merge: { base: commitC, tree: treeOf(commitD), verify: 'd'.repeat(64), reviewed: false },
  });

  // Delivery E: binary file + rule deletion (2 files, binary -> additions/deletions null, rules group -> null).
  const wtE = repo.worktree('e', 'toy/e', '2026-01-01T01:15:00Z');
  repo.commitIn(wtE, '2026-01-01T01:16:00Z', 'pic.bin', 'binary\0bytes', 'add binary');
  git(wtE, null, 'rm', 'rules/a');
  git(wtE, '2026-01-01T01:17:00Z', 'commit', '-m', 'drop rules a');
  const commitE = head(wtE);
  git(repo.repository, null, 'merge', '--ff-only', 'toy/e');
  decisions.push({
    digest: '5'.repeat(64),
    head: commitE,
    pullRequest: 5,
    decidedAt: '2026-01-01T01:18:00.000Z',
    merge: { base: commitD, tree: treeOf(commitE), verify: 'e'.repeat(64), reviewed: false },
  });

  // Also check empty commit as the very last delivery (no tail after it).
  git(repo.repository, '2026-01-01T01:18:30Z', 'commit', '--allow-empty', '-m', 'empty last');
  const commitF = head(repo.repository);
  decisions.push({
    digest: '6'.repeat(64),
    head: commitF,
    pullRequest: 6,
    decidedAt: '2026-01-01T01:18:45.000Z',
    merge: { base: commitE, tree: treeOf(commitF), verify: 'f'.repeat(64), reviewed: false },
  });
  git(repo.repository, null, 'update-ref', MAIN, commitF);
  const emptyEndLine = await readMainLine(
    repo.repository,
    { main: MAIN, idPattern: null },
    decisions,
  );
  const emptyEndResult = await readReportHistory(repo.repository, emptyEndLine, groups);
  assert.equal(emptyEndResult.incomplete, false);
  assert.equal(emptyEndResult.timedOut, false);
  assert.deepEqual(emptyEndResult.history.at(-1)?.commit, commitF);
  assert.deepEqual(emptyEndResult.history.at(-1)?.size, { files: 0, additions: 0, deletions: 0 });

  // Tail unregistered merge after the last delivery (changes roles group).
  const wtTail = repo.worktree('tail', 'toy/tail', '2026-01-01T01:19:00Z');
  repo.commitIn(wtTail, '2026-01-01T01:20:00Z', 'roles/rev', 'reviewer\n', 'add role');
  git(
    repo.repository,
    '2026-01-01T01:21:00Z',
    'merge',
    '--no-ff',
    'toy/tail',
    '-m',
    'unregistered tail',
  );
  const commitTail = head(repo.repository);

  git(repo.repository, null, 'update-ref', MAIN, commitTail);
  const mainLine = await readMainLine(repo.repository, { main: MAIN, idPattern: null }, decisions);
  const result = await readReportHistory(repo.repository, mainLine, groups);

  assert.equal(result.incomplete, false);
  assert.equal(result.timedOut, false);
  assert.deepEqual(
    result.history.map((item) => item.commit),
    [base, commitA, commitB, commitC, commitD, commitE, commitF, commitTail],
  );
  assert.deepEqual(
    result.history.map((item) => item.size),
    [
      null,
      { files: 2, additions: 4, deletions: 0 },
      { files: 2, additions: 3, deletions: 0 },
      { files: 2, additions: 8, deletions: 1 },
      { files: 0, additions: 0, deletions: 0 },
      { files: 2, additions: null, deletions: null },
      { files: 0, additions: 0, deletions: 0 },
      { files: 1, additions: 1, deletions: 0 },
    ],
  );
  for (const item of result.history) {
    assert.deepEqual(
      item.groups,
      (await readProcessState(repo.repository, item.commit, groups)).groups,
    );
  }

  // Refusal twins: unknown commit fails closed (incomplete, no fabricated state); non-hex id throws TypeError.
  const missingSha = 'e'.repeat(40);
  const brokenLine = {
    ...mainLine,
    line: mainLine.line.map((entry, idx) =>
      idx === mainLine.line.length - 2 ? { ...entry, commit: missingSha } : entry,
    ),
    merges: mainLine.merges.map((merge, idx) =>
      idx === mainLine.merges.length - 1 ? { ...merge, commit: missingSha } : merge,
    ),
  };
  const failed = await readReportHistory(repo.repository, brokenLine, groups);
  assert.equal(failed.incomplete, true);
  assert.equal(failed.timedOut, false);
  assert.equal(failed.history.length, 0);

  const injectedLine = {
    ...mainLine,
    line: mainLine.line.map((entry, idx) =>
      idx === mainLine.line.length - 2 ? { ...entry, commit: '--all' } : entry,
    ),
    merges: mainLine.merges.map((merge, idx) =>
      idx === mainLine.merges.length - 1 ? { ...merge, commit: '--all' } : merge,
    ),
  };
  await assert.rejects(readReportHistory(repo.repository, injectedLine, groups), TypeError);
});

test('the size of a landing comes from its two commits, whatever the working tree holds', async (t) => {
  const repo = toy(t);
  const { repository } = repo;
  const prices = (fee: number) =>
    Array.from({ length: 20 }, (_, at) => `price ${at === 7 ? fee : at}\n`).join('');
  repo.write('2026-01-01T01:00:00Z', 'fee.js', prices(7), 'prices');
  const base = head(repository);
  repo.write('2026-01-01T02:00:00Z', 'fee.js', prices(9), 'another fee');
  const landed = head(repository);
  // Both readers: the range as Git logs it, and the pairs along the landed line.
  const sizes = async () => {
    const ranged = await readProcessHistory(repository, { base, tip: landed }, groups);
    const merge = { commit: landed, base, mergedAt: '2026-01-01T02:00:00.000Z' };
    const line = [{ ...merge, tree: 'b'.repeat(40), named: true }];
    const merges = [{ ...merge, delivery: '1', tree: 'b'.repeat(40), pullRequest: 1 }];
    const paired = await readReportHistory(repository, { merges, landings: [merge], line }, groups);
    return [ranged.at(-1)!.size, paired.history.at(-1)!.size];
  };
  const size = { files: 1, additions: 1, deletions: 1 };
  assert.deepEqual(await sizes(), [size, size]);
  // What core.autocrlf=true leaves on Windows: CRLF in the folder, LF in the commits, a clean status.
  const path = join(repository, 'fee.js');
  writeFileSync(path, prices(9).replaceAll('\n', '\r\n'));
  // Git trusts only a file that is older than its index.
  utimesSync(path, 1_700_000_000, 1_700_000_000);
  git(repository, null, '-c', 'core.autocrlf=true', 'add', 'fee.js');
  assert.equal(git(repository, null, 'diff', '--cached', '--name-only'), '');
  assert.deepEqual(await sizes(), [size, size]);
  // A later landing says how Git shows such files. The size of this one stays.
  repo.write('2026-01-01T03:00:00Z', '.gitattributes', '*.js -diff\n', 'hide prices in diffs');
  assert.deepEqual(await sizes(), [size, size]);
});
