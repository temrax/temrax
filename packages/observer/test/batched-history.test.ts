import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import {
  analyze,
  buildReport,
  defaultPredicate,
  readCommitDeliveries,
  readDecisionCommits,
  readMainLine,
  recordBlob,
  recordBlobs,
  storedRecords,
  type DeliveryFacts,
  type DeliveryMerge,
  type StoredDecision,
} from '../src/index.ts';
import { readMarkedSessions } from '../src/mark-windows.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';

const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');

const looseObject = (repository: string, id: string) => {
  const file = join(repository, '.git', 'objects', id.slice(0, 2), id.slice(2));
  chmodSync(file, 0o666);
  return file;
};

const writeGit = (repository: string, args: readonly string[], input: string) =>
  execFileSync('git', args, { cwd: repository, input, encoding: 'utf8' }).trim();

test('readMainLine keeps full history including landings behind an old commit date', async (t) => {
  const repo = toy(t);
  repo.write('2025-12-01T10:00:00Z', 'first.txt', 'first\n', 'TOY.1 First change (#1)');
  // A commit with an older committer date sits after TOY.1; neither TOY.1 nor TOY.2 may be dropped.
  repo.write(
    '2025-01-05T10:00:00Z',
    'older-date.txt',
    'backdated\n',
    'TOY.2 Old dated change (#2)',
  );
  repo.write('2026-12-20T10:00:00Z', 'recent.txt', 'recent\n', 'TOY.3 Recent change (#3)');

  const full = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  assert.deepEqual(
    full.merges.map((item) => item.delivery),
    ['TOY.1', 'TOY.2', 'TOY.3'],
  );
});

test('storedRecords falls back one by one when a damaged loose blob breaks cat-file --batch (finding 5)', async (t) => {
  for (const mode of ['empty', 'truncated', 'garbage'] as const) {
    const repo = toy(t);
    const texts = ['one', 'two', 'three'].map(
      (label) =>
        `${label.repeat(4000)}${createHash('sha512').update(label).digest('hex').repeat(30)}`,
    );
    const ids = texts.map((text) =>
      writeGit(repo.repository, ['hash-object', '-w', '--stdin'], text),
    );
    const tree = writeGit(
      repo.repository,
      ['mktree'],
      texts.map((text, index) => `100644 blob ${ids[index]}\t${sha(text)}\n`).join(''),
    );
    const commit = writeGit(repo.repository, ['commit-tree', tree, '-m', 'store'], '');
    git(repo.repository, '2026-12-01T00:00:00Z', 'update-ref', 'refs/temrax/decisions', commit);

    const file = looseObject(repo.repository, ids[1]!);
    const bytes = readFileSync(file);
    writeFileSync(
      file,
      mode === 'empty'
        ? ''
        : mode === 'truncated'
          ? bytes.subarray(0, bytes.length - 40)
          : Buffer.concat([bytes.subarray(0, 60), Buffer.alloc(bytes.length - 60, 7)]),
    );

    const outcomes = new Map<string, string>();
    for await (const item of storedRecords(repo.repository, 'refs/temrax/decisions'))
      outcomes.set(item.digest, item.text === null ? 'unreadable' : 'ok');
    assert.equal(outcomes.get(sha(texts[0]!)), 'ok', `mode=${mode}`);
    assert.equal(outcomes.get(sha(texts[1]!)), 'unreadable', `mode=${mode}`);
    assert.equal(outcomes.get(sha(texts[2]!)), 'ok', `mode=${mode}`);
  }
});

const commitOn = (
  repo: ReturnType<typeof toy>,
  at: string,
  file: string,
  content: string,
  message: string,
) => {
  repo.write(at, file, content, message);
  return git(repo.repository, at, 'rev-parse', 'HEAD').trim();
};

test('readDecisionCommits keeps healthy heads when another decided head has a missing parent (finding 7a)', async (t) => {
  const repo = toy(t);
  const start = git(repo.repository, '2026-12-01T00:00:00Z', 'rev-parse', 'HEAD').trim();
  git(repo.repository, '2026-12-01T00:01:00Z', 'checkout', '-q', '-b', 'branch-a');
  const a1 = commitOn(repo, '2026-12-01T00:02:00Z', 'a.txt', 'a1\n', 'a1');
  const a2 = commitOn(repo, '2026-12-01T00:03:00Z', 'a.txt', 'a2\n', 'a2');
  git(repo.repository, '2026-12-01T00:04:00Z', 'checkout', '-q', '-b', 'branch-b', start);
  const b1 = commitOn(repo, '2026-12-01T00:05:00Z', 'b.txt', 'b1\n', 'b1');
  const b2 = commitOn(repo, '2026-12-01T00:06:00Z', 'b.txt', 'b2\n', 'b2');

  const startTree = git(
    repo.repository,
    '2026-12-01T00:06:00Z',
    'rev-parse',
    `${start}^{tree}`,
  ).trim();
  const makeMerge = (pr: number): DeliveryMerge => ({
    delivery: String(pr),
    commit: start,
    tree: startTree,
    mergedAt: '2026-12-01T01:00:00.000Z',
    pullRequest: pr,
  });
  const makeDecision = (pr: number, head: string): StoredDecision => ({
    digest: sha(`decision-${pr}`),
    decidedAt: null,
    pullRequest: pr,
    head,
    merge: null,
  });

  rmSync(looseObject(repo.repository, a1));
  const commits = await readDecisionCommits(repo.repository, {
    merges: [makeMerge(1), makeMerge(2)],
    main: MAIN,
    decisions: [makeDecision(1, a2), makeDecision(2, b2)],
  });
  assert.equal(commits.get(a2), '1');
  assert.equal(commits.get(b1), '2');
  assert.equal(commits.get(b2), '2');
});

test('readCommitDeliveries keeps healthy branches when another branch names a missing object or missing parent (finding 7b)', async (t) => {
  const repo = toy(t);
  const start = git(repo.repository, '2026-12-01T00:00:00Z', 'rev-parse', 'HEAD').trim();
  git(repo.repository, '2026-12-01T00:01:00Z', 'checkout', '-q', '-b', 'healthy');
  const a1 = commitOn(repo, '2026-12-01T00:02:00Z', 'a.txt', 'a1\n', 'a1');
  const a2 = commitOn(repo, '2026-12-01T00:03:00Z', 'a.txt', 'a2\n', 'a2');
  git(repo.repository, '2026-12-01T00:04:00Z', 'checkout', '-q', '-b', 'damaged', start);
  const d1 = commitOn(repo, '2026-12-01T00:05:00Z', 'd.txt', 'd1\n', 'd1');
  commitOn(repo, '2026-12-01T00:06:00Z', 'd.txt', 'd2\n', 'd2');
  rmSync(looseObject(repo.repository, d1));
  writeFileSync(
    join(repo.repository, '.git', 'refs', 'heads', 'missing-ref'),
    `${'f'.repeat(40)}\n`,
  );

  const merges: DeliveryMerge[] = [
    {
      delivery: '1',
      commit: start,
      tree: git(repo.repository, '2026-12-01T00:06:00Z', 'rev-parse', `${a2}^{tree}`).trim(),
      mergedAt: '2026-12-01T01:00:00.000Z',
      pullRequest: 1,
    },
  ];
  const bound = await readCommitDeliveries(repo.repository, {
    commits: [a1],
    merges,
    main: MAIN,
  });
  assert.equal(bound.get(a1), '1');
});

test('readMarkedSessions aims at the earliest open merge when one delivery landed twice (finding 9)', async (t) => {
  const repo = toy(t);
  const base = git(repo.repository, '2026-12-01T00:00:00Z', 'rev-parse', 'HEAD').trim();
  git(repo.repository, '2026-12-01T00:01:00Z', 'checkout', '-q', '-b', 'work');
  const head = commitOn(repo, '2026-12-01T00:02:00Z', 'feature.txt', 'v1\n', 'feature');
  const headTree = git(
    repo.repository,
    '2026-12-01T00:02:00Z',
    'rev-parse',
    `${head}^{tree}`,
  ).trim();
  git(repo.repository, '2026-12-01T00:03:00Z', 'checkout', '-q', 'main');
  const firstLanding = commitOn(
    repo,
    '2026-12-01T01:00:00Z',
    'other.txt',
    'm1\n',
    'TOY.1 first (#1)',
  );
  const firstTree = git(
    repo.repository,
    '2026-12-01T01:00:00Z',
    'rev-parse',
    `${firstLanding}^{tree}`,
  ).trim();
  const secondLanding = commitOn(
    repo,
    '2026-12-01T02:00:00Z',
    'other.txt',
    'm2\n',
    'TOY.1 second (#2)',
  );

  const merges: DeliveryMerge[] = [
    {
      delivery: 'TOY.1',
      commit: firstLanding,
      base,
      tree: firstTree,
      mergedAt: '2026-12-01T01:00:00.000Z',
      pullRequest: 1,
    },
    {
      delivery: 'TOY.1',
      commit: secondLanding,
      base: firstLanding,
      tree: headTree,
      mergedAt: '2026-12-01T02:00:00.000Z',
      pullRequest: 2,
    },
  ];
  const sessions = await readMarkedSessions(repo.repository, {
    marks: [
      {
        session: 's1',
        worktree: null,
        head,
        at: '2026-12-01T00:30:00.000Z',
      },
    ],
    merges,
    main: MAIN,
    heads: [1, 2].map((pullRequest) => ({ head, pullRequest })),
    roots: new Map(),
  });
  const [session] = [...sessions.values()];
  assert.ok(session);
  assert.equal(session.marks[0]!.aim?.commit, firstLanding);
});

test('processLog keeps the 256 MiB output cap rather than a 64 MiB cut-off (finding 10)', () => {
  const source = readFileSync(new URL('../src/local-git.ts', import.meta.url), 'utf8');
  assert.match(source, /maxBuffer:\s*256 \* 1024 \* 1024/u);
  assert.doesNotMatch(source, /64 \* 1024 \* 1024/u);
});

test('recordBlobs batches blob reads in order and answers null for missing or non-blob ids', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-10T10:00:00Z', 'a.txt', 'alpha\nline2\n', 'TOY.1 A (#1)');
  repo.write('2026-01-11T10:00:00Z', 'b.txt', 'beta with utf8: äöü\n', 'TOY.2 B (#2)');
  const blobA = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD:a.txt').trim();
  const blobB = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD:b.txt').trim();
  const commitId = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD').trim();
  const missingId = 'f'.repeat(40);

  const batch = await recordBlobs(repo.repository, [blobA, missingId, blobB, commitId]);
  assert.equal(batch[0], await recordBlob(repo.repository, blobA));
  assert.equal(batch[1], null);
  assert.equal(batch[2], await recordBlob(repo.repository, blobB));
  assert.equal(batch[3], null);
  assert.deepEqual(await recordBlobs(repo.repository, []), []);
  await assert.rejects(recordBlobs(repo.repository, ['--batch']), TypeError);
});

test('analyze and buildReport scale linearly across thousands of deliveries without quadratic scans', () => {
  const count = 4000;
  const deliveries: DeliveryFacts[] = [];
  const journalLines: string[] = [];
  let previousHash: string | null = null;
  for (let i = 1; i <= count; i += 1) {
    const id = String(i);
    const commit = sha(`commit-${i}`).slice(0, 40);
    const tree = sha(`tree-${i}`).slice(0, 40);
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    deliveries.push({
      delivery: id,
      merges: [{ delivery: id, commit, tree, mergedAt: at, pullRequest: i }],
    });
    const event = {
      schemaVersion: 2,
      kind: 'merge',
      eventId: sha(`event-${i}`),
      occurredAt: at,
      observedAt: '2026-12-22T12:00:00Z',
      stream: 'operational',
      source: {
        adapter: 'git-merge',
        adapterVersion: 1,
        formatVersion: 'git-1',
        clientVersion: null,
      },
      context: { delivery: id },
      payload: {
        delivery: id,
        commit,
        base: null,
        tree,
        pullRequest: i,
        repository: 'toy/large',
      },
    };
    const entryHash = sha(`entry-${i}-${previousHash ?? 'root'}`);
    journalLines.push(
      JSON.stringify({
        schemaVersion: 1,
        sequence: i,
        previousHash,
        entryHash,
        recordedAt: '2026-12-22T12:00:00Z',
        event,
      }),
    );
    previousHash = entryHash;
  }

  const started = performance.now();
  const analysis = analyze({
    journalLines,
    attribution: { attributed: [] },
    deliveries,
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  const report = buildReport({
    analysis,
    journalLines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-12-22T12:00:00Z',
    run: null,
  });
  const elapsedMs = performance.now() - started;
  assert.equal(report.deliveries.length, count);
  assert.ok(
    elapsedMs < 15_000,
    `expected linear analysis under 15s, took ${Math.round(elapsedMs)}ms`,
  );
});
