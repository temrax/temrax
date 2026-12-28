// V1.252: repositories with many branches pass tips and exclusions over `--stdin` and answer
// main-line ancestry from one graph read, so Git starts stay constant from 10 to 900 branches and
// Windows never hits the command-line length limit.
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import type { DeliveryMerge, LineEntry } from '../src/deliveries.ts';
import {
  branchTips,
  commitTimes,
  commitsOffMain,
  knownCommits,
  offMainGraph,
  rangeGraph,
} from '../src/local-git.ts';
import { readMarkedSessions } from '../src/mark-windows.ts';
import { readSetupDay } from '../src/setup-day.ts';
import { readCommitDeliveries, readWorkWindows } from '../src/work-windows.ts';

const MAIN = 'refs/heads/main';
const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');

const gitEnv = (date: string) => {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return {
    ...base,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy@example.invalid',
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
  };
};

function runGit(
  cwd: string,
  args: readonly string[],
  date = '2026-12-01T10:00:00Z',
  input?: string,
): string {
  return execFileSync(testGit, args, {
    cwd,
    input,
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnv(date),
  }).trim();
}

async function countGitStarts<T>(fn: () => Promise<T>) {
  const spawns: ChildProcess[] = [];
  const starts = channel('child_process');
  const capture = (message: unknown) => {
    spawns.push((message as { process: ChildProcess }).process);
  };
  starts.subscribe(capture);
  try {
    const value = await fn();
    const gitSpawns = spawns.filter((child) => child.spawnfile?.toLowerCase().includes('git'));
    const isAncestorCalls = gitSpawns.filter(
      (child) =>
        child.spawnargs.includes('merge-base') && child.spawnargs.includes('--is-ancestor'),
    ).length;
    return { value, starts: gitSpawns.length, isAncestorCalls };
  } finally {
    starts.unsubscribe(capture);
  }
}

interface ManyBranchRepo {
  readonly repository: string;
  readonly worktree: string;
  readonly base: string;
  readonly mainHead: string;
  readonly matchedTip: string;
  readonly backdatedMerged: string;
  readonly branchCommits: readonly string[];
  readonly merges: readonly DeliveryMerge[];
  readonly line: readonly LineEntry[];
}

function makeManyBranchRepo(t: TestContext, branchCount: number): ManyBranchRepo {
  const root = mkdtempSync(join(tmpdir(), `temrax-many-branches-${branchCount}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'repo');
  mkdirSync(repository);
  runGit(repository, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(join(repository, 'README.md'), 'start\n');
  runGit(repository, ['add', 'README.md']);
  runGit(repository, ['commit', '--quiet', '--no-gpg-sign', '-m', 'start'], '2026-12-01T00:00:00Z');
  const base = runGit(repository, ['rev-parse', 'HEAD']);
  const baseTree = runGit(repository, ['rev-parse', 'HEAD^{tree}']);

  // Second commit adds temrax.config.json so readSetupDay finds a setup boundary at index 1.
  writeFileSync(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  runGit(repository, ['add', 'temrax.config.json']);
  runGit(
    repository,
    ['commit', '--quiet', '--no-gpg-sign', '-m', 'TOY.1 Setup (#1)'],
    '2026-12-02T00:00:00Z',
  );
  const setupCommit = runGit(repository, ['rev-parse', 'HEAD']);
  const setupTree = runGit(repository, ['rev-parse', 'HEAD^{tree}']);

  // A worktree whose off-main head is squashed onto main as TOY.2 (#2).
  const worktree = join(root, 'wt-work');
  runGit(
    repository,
    ['worktree', 'add', '--quiet', '-b', 'toy/work', worktree, 'main'],
    '2026-12-03T00:00:00Z',
  );
  writeFileSync(join(worktree, 'work.txt'), 'v1\n');
  runGit(worktree, ['add', 'work.txt']);
  runGit(worktree, ['commit', '--quiet', '--no-gpg-sign', '-m', 'work 1'], '2026-12-03T01:00:00Z');
  writeFileSync(join(worktree, 'work.txt'), 'v2\n');
  runGit(worktree, ['add', 'work.txt']);
  runGit(worktree, ['commit', '--quiet', '--no-gpg-sign', '-m', 'work 2'], '2026-12-03T02:00:00Z');
  const matchedTip = runGit(worktree, ['rev-parse', 'HEAD']);

  runGit(repository, ['merge', '--squash', '--quiet', 'toy/work'], '2026-12-03T03:00:00Z');
  runGit(
    repository,
    ['commit', '--quiet', '--no-gpg-sign', '-m', 'TOY.2 Work (#2)'],
    '2026-12-03T03:00:00Z',
  );
  const merge2 = runGit(repository, ['rev-parse', 'HEAD']);
  const merge2Tree = runGit(repository, ['rev-parse', 'HEAD^{tree}']);

  // A feature merged via --no-ff followed by 8 backdated main commits (triggers rev-list date slop).
  runGit(repository, ['checkout', '--quiet', '-b', 'toy/merged'], '2026-12-04T00:00:00Z');
  writeFileSync(join(repository, 'merged.txt'), 'merged\n');
  runGit(repository, ['add', 'merged.txt']);
  runGit(
    repository,
    ['commit', '--quiet', '--no-gpg-sign', '-m', 'merged feat'],
    '2026-12-10T12:00:00Z',
  );
  const backdatedMerged = runGit(repository, ['rev-parse', 'HEAD']);
  runGit(repository, ['checkout', '--quiet', 'main'], '2026-12-10T12:01:00Z');
  writeFileSync(join(repository, 'side.txt'), 'side\n');
  runGit(repository, ['add', 'side.txt']);
  runGit(repository, ['commit', '--quiet', '--no-gpg-sign', '-m', 'side'], '2026-12-10T12:01:30Z');
  const merge3Base = runGit(repository, ['rev-parse', 'HEAD']);
  runGit(
    repository,
    ['merge', '--no-ff', '--quiet', '--no-gpg-sign', '-m', 'TOY.3 Merged (#3)', 'toy/merged'],
    '2026-12-10T12:02:00Z',
  );
  const merge3 = runGit(repository, ['rev-parse', 'HEAD']);
  const merge3Tree = runGit(repository, ['rev-parse', 'HEAD^{tree}']);

  const line: LineEntry[] = [
    {
      commit: base,
      tree: baseTree,
      base: null,
      mergedAt: '2026-12-01T00:00:00.000Z',
      named: false,
    },
    {
      commit: setupCommit,
      tree: setupTree,
      base,
      mergedAt: '2026-12-02T00:00:00.000Z',
      named: true,
    },
    {
      commit: merge2,
      tree: merge2Tree,
      base: setupCommit,
      mergedAt: '2026-12-03T03:00:00.000Z',
      named: true,
    },
    {
      commit: merge3,
      tree: merge3Tree,
      base: merge3Base,
      mergedAt: '2026-12-10T12:02:00.000Z',
      named: true,
    },
  ];
  let prev = merge3;
  for (let day = 1; day <= 8; day += 1) {
    const stamp = `2025-01-${String(day).padStart(2, '0')}T00:00:00Z`;
    writeFileSync(join(repository, `back-${day}.txt`), `${day}\n`);
    runGit(repository, ['add', `back-${day}.txt`]);
    runGit(repository, ['commit', '--quiet', '--no-gpg-sign', '-m', `back ${day}`], stamp);
    const c = runGit(repository, ['rev-parse', 'HEAD']);
    const tree = runGit(repository, ['rev-parse', 'HEAD^{tree}']);
    line.push({
      commit: c,
      tree,
      base: prev,
      mergedAt: `${stamp.slice(0, -1)}.000Z`,
      named: false,
    });
    prev = c;
  }
  const mainHead = prev;

  // Create `branchCount` distinct off-main branches in one fast-import call.
  const fi: string[] = [];
  for (let i = 1; i <= branchCount; i += 1) {
    const unix = 1_797_100_000 + i;
    const msg = `branch-${i}`;
    const body = `branch ${i}\n`;
    fi.push(
      `commit refs/heads/br-${String(i).padStart(4, '0')}`,
      `mark :${i}`,
      `author Toy Author <toy@example.invalid> ${unix} +0000`,
      `committer Toy Author <toy@example.invalid> ${unix} +0000`,
      `data ${Buffer.byteLength(msg)}\n${msg}`,
      `from ${mainHead}`,
      `M 100644 inline branch-${i}.txt`,
      `data ${Buffer.byteLength(body)}\n${body}`,
    );
  }
  runGit(repository, ['fast-import', '--quiet'], '2026-12-11T00:00:00Z', `${fi.join('\n')}\n`);

  const branchCommits = runGit(repository, [
    'for-each-ref',
    '--format=%(objectname)',
    'refs/heads/br-*',
  ])
    .split(/\r?\n/u)
    .filter(Boolean);

  const merges: DeliveryMerge[] = [
    {
      delivery: 'TOY.1',
      commit: setupCommit,
      base,
      tree: setupTree,
      mergedAt: '2026-12-02T00:00:00.000Z',
      pullRequest: 1,
    },
    {
      delivery: 'TOY.2',
      commit: merge2,
      base: setupCommit,
      tree: merge2Tree,
      mergedAt: '2026-12-03T03:00:00.000Z',
      pullRequest: 2,
    },
    {
      delivery: 'TOY.3',
      commit: merge3,
      base: merge3Base,
      tree: merge3Tree,
      mergedAt: '2026-12-10T12:02:00.000Z',
      pullRequest: 3,
    },
  ];

  return {
    repository,
    worktree,
    base,
    mainHead,
    matchedTip,
    backdatedMerged,
    branchCommits,
    merges,
    line,
  };
}

test('stdin Git readers refuse unsafe arguments before starting Git', async (t) => {
  const repo = makeManyBranchRepo(t, 2);
  const { starts } = await countGitStarts(async () => {
    await assert.rejects(rangeGraph(repo.repository, '--all', []), TypeError);
    await assert.rejects(rangeGraph(repo.repository, 'HEAD', []), TypeError);
    await assert.rejects(rangeGraph(repo.repository, repo.mainHead, ['--all']), TypeError);
    assert.throws(() => commitsOffMain(repo.repository, [], MAIN), TypeError);
    assert.throws(() => commitsOffMain(repo.repository, ['--all'], MAIN), TypeError);
    assert.throws(() => commitsOffMain(repo.repository, [repo.mainHead], 'HEAD'), TypeError);
    await assert.rejects(offMainGraph(repo.repository, ['--all'], MAIN), TypeError);
    await assert.rejects(knownCommits(repo.repository, ['--all']), TypeError);
    await assert.rejects(commitTimes(repo.repository, ['--all']), TypeError);
  });
  assert.equal(starts, 0);
});

test('local-git --stdin readers handle 900 branches in one Git start each without ENAMETOOLONG', async (t) => {
  const repo = makeManyBranchRepo(t, 900);
  const tips = await branchTips(repo.repository);
  assert.ok(tips.length >= 902);

  const com = await countGitStarts(() => commitsOffMain(repo.repository, repo.branchCommits, MAIN));
  assert.equal(com.starts, 1);
  assert.equal(com.value.split('\n').filter(Boolean).length, 900);

  const rg = await countGitStarts(() => rangeGraph(repo.repository, repo.mainHead, tips));
  assert.equal(rg.starts, 1);
  assert.equal(rg.value.size, 0);

  const mainGraph = await countGitStarts(() => rangeGraph(repo.repository, MAIN, []));
  assert.equal(mainGraph.starts, 1);
  assert.ok(mainGraph.value.has(repo.backdatedMerged));
  assert.ok(!mainGraph.value.has(repo.matchedTip));

  const off = await countGitStarts(() => offMainGraph(repo.repository, repo.branchCommits, MAIN));
  assert.equal(off.starts, 1);
  assert.equal(off.value.size, 900);

  const known = await countGitStarts(() => knownCommits(repo.repository, tips));
  assert.equal(known.starts, 1);
  assert.equal(known.value.size, tips.length);

  const times = await countGitStarts(() => commitTimes(repo.repository, tips));
  assert.equal(times.starts, 1);
  assert.equal(times.value.size, tips.length);
});

test('Git start counts stay equal from 10 to 900 branches with exact results and zero per-commit isAncestor spawns', async (t) => {
  const small = makeManyBranchRepo(t, 10);
  const large = makeManyBranchRepo(t, 900);

  // 1. readCommitDeliveries: same Git starts for 10 branches vs 900 branches (and 10 vs 900 candidates).
  const delSmall = await countGitStarts(() =>
    readCommitDeliveries(small.repository, {
      commits: [small.matchedTip, small.backdatedMerged, ...small.branchCommits],
      merges: small.merges,
      main: MAIN,
    }),
  );
  const delLarge = await countGitStarts(() =>
    readCommitDeliveries(large.repository, {
      commits: [large.matchedTip, large.backdatedMerged, ...large.branchCommits],
      merges: large.merges,
      main: MAIN,
    }),
  );
  assert.equal(delSmall.starts, delLarge.starts);
  assert.equal(delSmall.isAncestorCalls, 0);
  assert.equal(delLarge.isAncestorCalls, 0);
  assert.equal(delSmall.value.get(small.matchedTip), 'TOY.2');
  assert.equal(delLarge.value.get(large.matchedTip), 'TOY.2');
  assert.equal(delSmall.value.get(small.backdatedMerged), null);
  assert.equal(delLarge.value.get(large.backdatedMerged), null);

  // 2. readWorkWindows: same Git starts and identical window output across 10 and 900 branches.
  const session = sha('v1252-session');
  const winSmall = await countGitStarts(() =>
    readWorkWindows(small.repository, {
      merges: small.merges,
      main: MAIN,
      observedAt: '2026-12-20T00:00:00.000Z',
      stream: 'operational',
      sessions: [{ session, worktree: small.worktree, since: '2026-12-03T00:30:00.000Z' }],
    }),
  );
  const winLarge = await countGitStarts(() =>
    readWorkWindows(large.repository, {
      merges: large.merges,
      main: MAIN,
      observedAt: '2026-12-20T00:00:00.000Z',
      stream: 'operational',
      sessions: [{ session, worktree: large.worktree, since: '2026-12-03T00:30:00.000Z' }],
    }),
  );
  assert.equal(winSmall.starts, winLarge.starts);
  assert.equal(winSmall.isAncestorCalls, 0);
  assert.equal(winLarge.isAncestorCalls, 0);
  assert.equal(winSmall.value.placed, 1);
  assert.equal(winLarge.value.placed, 1);
  assert.equal(winSmall.value.lines.length, winLarge.value.lines.length);
  const deliveryOf = (line: string) =>
    (JSON.parse(line) as { context: { delivery?: string } }).context.delivery;
  assert.deepEqual(winSmall.value.lines.map(deliveryOf), winLarge.value.lines.map(deliveryOf));

  // 3. readMarkedSessions: same Git starts for 10 vs 900 marked branches, backdated on-main still recognized.
  const makeMarks = (repo: ManyBranchRepo) => [
    { session: 's-matched', worktree: null, head: repo.matchedTip, at: '2026-12-03T02:30:00.000Z' },
    {
      session: 's-backdated',
      worktree: null,
      head: repo.backdatedMerged,
      at: '2026-12-10T12:00:30.000Z',
    },
    ...repo.branchCommits.map((head, index) => ({
      session: `s-br-${index}`,
      worktree: null,
      head,
      at: '2026-12-12T00:00:00.000Z',
    })),
  ];
  const marksSmall = await countGitStarts(() =>
    readMarkedSessions(small.repository, {
      marks: makeMarks(small),
      merges: small.merges,
      main: MAIN,
      roots: new Map(),
    }),
  );
  const marksLarge = await countGitStarts(() =>
    readMarkedSessions(large.repository, {
      marks: makeMarks(large),
      merges: large.merges,
      main: MAIN,
      roots: new Map(),
    }),
  );
  assert.equal(marksSmall.starts, marksLarge.starts);
  assert.equal(marksSmall.isAncestorCalls, 0);
  assert.equal(marksLarge.isAncestorCalls, 0);
  const aimOf = (sessions: Awaited<ReturnType<typeof readMarkedSessions>>, sessionId: string) =>
    [...sessions.values()].find((item) => item.id === sessionId)?.marks[0]?.aim?.delivery;
  assert.equal(aimOf(marksSmall.value, 's-matched'), 'TOY.2');
  assert.equal(aimOf(marksLarge.value, 's-matched'), 'TOY.2');
  assert.equal(aimOf(marksSmall.value, 's-backdated'), 'TOY.3');
  assert.equal(aimOf(marksLarge.value, 's-backdated'), 'TOY.3');

  // 4. readSetupDay: same Git starts for 10 vs 900 heads.
  const now = Date.parse('2026-12-20T00:00:00.000Z');
  const setupSmall = await countGitStarts(() =>
    readSetupDay(small.repository, {
      line: small.line,
      marks: [],
      heads: small.branchCommits.map((head, i) => ({ head, pullRequest: 100 + i })),
      now,
    }),
  );
  const setupLarge = await countGitStarts(() =>
    readSetupDay(large.repository, {
      line: large.line,
      marks: [],
      heads: large.branchCommits.map((head, i) => ({ head, pullRequest: 100 + i })),
      now,
    }),
  );
  assert.equal(setupSmall.starts, setupLarge.starts);
  assert.deepEqual(setupSmall.value, setupLarge.value);
});
