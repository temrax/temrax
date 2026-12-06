// The tree check decides from invented API answers (and, in the last group, from a real Git
// repository below a temporary folder) whether a push to `main` repeats a green pull request run.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { checkTree, liveEvidence, type Evidence, type Fetcher } from '../ci/tree-check.ts';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'ci', 'tree-check.ts');
const PUSHED = 'a'.repeat(40);
const PARENT = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);

const scratch = mkdtempSync(path.join(tmpdir(), 'temrax-tree-check-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The head of a pull request from a branch of this repository, as the API shows it. */
function headOf(sha: string, overrides: Record<string, unknown> = {}) {
  return {
    sha,
    ref: 'feature',
    repo: { full_name: 'owner/name', owner: { login: 'owner' } },
    ...overrides,
  };
}

function pullRequest(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    merged_at: '2026-12-06T10:00:00Z',
    merge_commit_sha: PUSHED,
    base: { ref: 'main', repo: { full_name: 'owner/name' } },
    head: headOf(HEAD),
    ...overrides,
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    head_sha: HEAD,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-12-06T09:00:00Z',
    head_branch: 'feature',
    head_repository: { full_name: 'owner/name' },
    // GitHub leaves this list empty for the runs of the pull request event.
    pull_requests: [],
    ...overrides,
  };
}

function runList(...runs: unknown[]) {
  return { total_count: runs.length, workflow_runs: runs };
}

interface Scenario {
  pullRequests: () => unknown;
  branchPullRequests: () => unknown;
  events: () => unknown;
  runs: () => unknown;
  parents: string[];
  trees: Record<string, string>;
  ancestors: boolean;
  pauses: number[];
  fetched: Array<[number, string]>;
}

/** Evidence of a clean, verifiable merge; each case changes one thing. */
function scenario(changes: Partial<Scenario> = {}): { evidence: Evidence; state: Scenario } {
  const state: Scenario = {
    pullRequests: () => [pullRequest()],
    branchPullRequests: () => [{ number: 7 }],
    events: () => [{ event: 'merged' }, { event: 'labeled' }],
    runs: () => runList(run()),
    parents: [PARENT],
    trees: { [PUSHED]: 'tree-1', [HEAD]: 'tree-1' },
    ancestors: true,
    pauses: [],
    fetched: [],
    ...changes,
  };
  const evidence: Evidence = {
    pullRequestsOf: async () => state.pullRequests(),
    pullRequestsOfBranch: async () => state.branchPullRequests(),
    pullRequestEventsOf: async () => state.events(),
    runsOf: async () => state.runs(),
    parentsOf: () => state.parents,
    fetchPullRequestHead: (number, headSha) => void state.fetched.push([number, headSha]),
    treeOf: (sha) => {
      const tree = state.trees[sha];
      if (tree === undefined) throw new Error(`unknown commit ${sha}`);
      return tree;
    },
    isAncestor: () => state.ancestors,
    pause: async (milliseconds) => void state.pauses.push(milliseconds),
  };
  return { evidence, state };
}

async function verdictOf(changes: Partial<Scenario> = {}) {
  const { evidence } = scenario(changes);
  return checkTree(PUSHED, evidence);
}

test('an equal tree with a green pull request run is verified', async () => {
  const { evidence, state } = scenario();
  const verdict = await checkTree(PUSHED, evidence);
  assert.equal(verdict.verified, true);
  assert.deepEqual(state.fetched, [[7, HEAD]]);
});

test('a different tree gets the full run', async () => {
  const verdict = await verdictOf({ trees: { [PUSHED]: 'tree-2', [HEAD]: 'tree-1' } });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /tree/);
});

test('a head that does not contain the previous main gets the full run', async () => {
  const verdict = await verdictOf({ ancestors: false });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /previous main/);
});

for (const [name, conclusion, status] of [
  ['failed', 'failure', 'completed'],
  ['cancelled', 'cancelled', 'completed'],
  ['skipped', 'skipped', 'completed'],
  ['still running', null, 'in_progress'],
] as const) {
  test(`a run that ${name} gets the full run`, async () => {
    const verdict = await verdictOf({ runs: () => runList(run({ conclusion, status })) });
    assert.equal(verdict.verified, false);
    assert.match(verdict.reason, /latest CI run/);
  });
}

test('a missing run gets the full run', async () => {
  assert.equal((await verdictOf({ runs: () => runList() })).verified, false);
});

test('runs of another head or another event do not count', async () => {
  const verdict = await verdictOf({
    runs: () => runList(run({ head_sha: 'd'.repeat(40) }), run({ id: 2, event: 'push' })),
  });
  assert.equal(verdict.verified, false);
});

test('a run of another branch or another repository does not count', async () => {
  for (const other of [{ head_branch: 'other' }, { head_repository: { full_name: 'fork/name' } }])
    assert.equal((await verdictOf({ runs: () => runList(run(other)) })).verified, false);
});

test('a head branch with another pull request gets the full run', async () => {
  for (const branchPullRequests of [
    [{ number: 7 }, { number: 3 }],
    [{ number: 3 }],
    [],
    () => 'not a list',
  ])
    assert.equal(
      (
        await verdictOf({
          branchPullRequests:
            typeof branchPullRequests === 'function'
              ? branchPullRequests
              : () => branchPullRequests,
        })
      ).verified,
      false,
    );
});

test('a pull request from a fork or with an unreadable head branch gets the full run', async () => {
  for (const head of [
    headOf(HEAD, { repo: { full_name: 'fork/name', owner: { login: 'fork' } } }),
    headOf(HEAD, { ref: undefined }),
    headOf(HEAD, { repo: null }),
    headOf(HEAD, { repo: { full_name: 'owner/name' } }),
  ])
    assert.equal(
      (await verdictOf({ pullRequests: () => [pullRequest({ head })] })).verified,
      false,
    );
});

test('a pull request that changed its base, or whose events are unreadable, gets the full run', async () => {
  for (const events of [
    [{ event: 'labeled' }, { event: 'base_ref_changed' }],
    [{ event: 'labeled' }, {}],
    ['text'],
    'not a list',
    Array.from({ length: 100 }, () => ({ event: 'labeled' })),
  ])
    assert.equal((await verdictOf({ events: () => events })).verified, false);
});

test('a newer run with unreadable binding data cannot hide behind an older green one', async () => {
  const newer = { id: 2, created_at: '2026-12-06T09:30:00Z', conclusion: 'failure' };
  for (const unreadable of [
    { head_branch: undefined },
    { head_branch: null },
    { head_repository: null },
    { head_repository: {} },
    { head_branch: 'other' },
    { head_sha: undefined },
    { event: undefined },
    { event: '' },
    { head_sha: '' },
    { head_sha: 'not-a-sha' },
    { head_sha: 'C'.repeat(40) },
  ])
    assert.equal(
      (await verdictOf({ runs: () => runList(run({ id: 1 }), run({ ...newer, ...unreadable })) }))
        .verified,
      false,
    );
  assert.equal((await verdictOf({ runs: () => runList(run(), 'text') })).verified, false);
});

test('a run without a readable start time gets the full run', async () => {
  for (const created_at of [undefined, '', 'yesterday', 7])
    assert.equal(
      (
        await verdictOf({
          runs: () => runList(run({ id: 1 }), run({ id: 2, created_at, conclusion: 'failure' })),
        })
      ).verified,
      false,
    );
});

test('runs whose order cannot be told get the full run', async () => {
  const tie = '2026-12-06T09:00:00Z';
  for (const failedId of ['2', undefined, 1, 1.5, null])
    assert.equal(
      (
        await verdictOf({
          runs: () =>
            runList(
              run({ id: 1, created_at: tie }),
              run({ id: failedId, created_at: tie, conclusion: 'failure' }),
            ),
        })
      ).verified,
      false,
    );
});

test('the latest run decides, not an earlier green one', async () => {
  const red = await verdictOf({
    runs: () =>
      runList(
        run({ id: 1, created_at: '2026-12-06T09:00:00Z' }),
        run({ id: 2, created_at: '2026-12-06T09:30:00Z', conclusion: 'failure' }),
      ),
  });
  assert.equal(red.verified, false);
  const green = await verdictOf({
    runs: () =>
      runList(
        run({ id: 1, created_at: '2026-12-06T09:00:00Z', conclusion: 'failure' }),
        run({ id: 2, created_at: '2026-12-06T09:30:00Z' }),
      ),
  });
  assert.equal(green.verified, true);
});

test('an incomplete or unreadable run list gets the full run', async () => {
  assert.equal(
    (await verdictOf({ runs: () => ({ total_count: 150, workflow_runs: [run()] }) })).verified,
    false,
  );
  assert.equal((await verdictOf({ runs: () => 'not a list' })).verified, false);
  assert.equal((await verdictOf({ runs: () => ({ workflow_runs: [run()] }) })).verified, false);
});

test('no pull request gets the full run, after asking again', async () => {
  const { evidence, state } = scenario({ pullRequests: () => [] });
  const verdict = await checkTree(PUSHED, evidence);
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /no pull request/);
  assert.equal(state.pauses.length, 2);
});

test('a pull request that GitHub names only on the second answer is verified', async () => {
  let answers = 0;
  const verdict = await verdictOf({ pullRequests: () => (answers++ === 0 ? [] : [pullRequest()]) });
  assert.equal(verdict.verified, true);
});

test('two pull requests get the full run', async () => {
  const verdict = await verdictOf({
    pullRequests: () => [pullRequest(), pullRequest({ number: 8 })],
  });
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /2 pull requests/);
});

for (const [name, overrides] of [
  ['is not merged', { merged_at: null }],
  ['has an empty merge time', { merged_at: '' }],
  ['has an unreadable merge time', { merged_at: 'never' }],
  ['has another merge commit', { merge_commit_sha: PARENT }],
  ['targets another branch', { base: { ref: 'release' } }],
  ['has no number', { number: undefined }],
  ['has an unreadable head', { head: { sha: 'abc' } }],
] as const) {
  test(`a pull request that ${name} gets the full run`, async () => {
    const verdict = await verdictOf({ pullRequests: () => [pullRequest(overrides)] });
    assert.equal(verdict.verified, false);
  });
}

test('an answer that is not a list of objects gets the full run', async () => {
  assert.equal(
    (await verdictOf({ pullRequests: () => ({ message: 'Not Found' }) })).verified,
    false,
  );
  assert.equal((await verdictOf({ pullRequests: () => ['text'] })).verified, false);
});

test('a merge commit or a root commit gets the full run', async () => {
  assert.equal((await verdictOf({ parents: [PARENT, HEAD] })).verified, false);
  assert.equal((await verdictOf({ parents: [] })).verified, false);
});

test('an error of the API or of Git gets the full run instead of failing', async () => {
  const failingPulls = await verdictOf({
    pullRequests: () => {
      throw new Error('GitHub answered 502');
    },
  });
  assert.equal(failingPulls.verified, false);
  assert.match(failingPulls.reason, /502/);
  const failingRuns = await verdictOf({
    runs: () => {
      throw new Error('timeout');
    },
  });
  assert.equal(failingRuns.verified, false);
  const unknownHead = await verdictOf({ trees: { [PUSHED]: 'tree-1' } });
  assert.equal(unknownHead.verified, false);
});

test('a pushed commit that is not a full SHA gets the full run', async () => {
  const { evidence } = scenario();
  assert.equal((await checkTree('main', evidence)).verified, false);
});

// ---- Real Git below a temporary folder, with invented API answers ---------------------------

function git(folder: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

interface Remote {
  /** A clone that holds only `main`, as the checkout of the push run does. */
  checkout: string;
  squash: string;
  head: string;
}

/** `squashContent` is what the squash commit writes; the pull request head writes `feature`. */
function buildRemote(name: string, squashContent: string): Remote {
  const origin = path.join(scratch, `${name}-origin`);
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '--initial-branch=main');
  writeFileSync(path.join(origin, 'a.txt'), 'base\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'base');
  git(origin, 'checkout', '--quiet', '-b', 'feature');
  writeFileSync(path.join(origin, 'b.txt'), 'feature\n');
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'feature');
  const head = git(origin, 'rev-parse', 'HEAD').trim();
  git(origin, 'update-ref', 'refs/pull/7/head', head);
  git(origin, 'checkout', '--quiet', 'main');
  writeFileSync(path.join(origin, 'b.txt'), squashContent);
  git(origin, 'add', '.');
  git(origin, 'commit', '--quiet', '-m', 'Feature (#7)');
  const squash = git(origin, 'rev-parse', 'HEAD').trim();
  const checkout = path.join(scratch, `${name}-checkout`);
  git(scratch, 'clone', '--quiet', '--single-branch', '--branch', 'main', origin, checkout);
  return { checkout, squash, head };
}

function liveScenario(remote: Remote, answers: { runs?: unknown } = {}): Evidence {
  const fetcher: Fetcher = async (url) => {
    const body = url.includes('/commits/')
      ? [pullRequest({ merge_commit_sha: remote.squash, head: headOf(remote.head) })]
      : url.includes('/events?')
        ? [{ event: 'merged' }]
        : url.includes('/pulls?')
          ? [{ number: 7 }]
          : (answers.runs ?? runList(run({ head_sha: remote.head })));
    return { ok: true, status: 200, json: async () => body };
  };
  return liveEvidence({
    repository: 'owner/name',
    token: 'invented',
    apiUrl: 'https://api.invalid',
    fetcher,
    git: (args) => git(remote.checkout, ...args),
  });
}

test('real Git: a squash commit with the head tree is verified', async () => {
  const remote = buildRemote('equal', 'feature\n');
  const verdict = await checkTree(remote.squash, liveScenario(remote));
  assert.deepEqual(verdict, { verified: true, reason: 'the latest CI run on the head succeeded' });
});

test('real Git: a squash commit with another tree gets the full run', async () => {
  const remote = buildRemote('different', 'feature, edited at merge\n');
  const verdict = await checkTree(remote.squash, liveScenario(remote));
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /tree/);
});

test('real Git: a failed run gets the full run', async () => {
  const remote = buildRemote('red', 'feature\n');
  const runs = runList(run({ head_sha: remote.head, conclusion: 'failure' }));
  assert.equal((await checkTree(remote.squash, liveScenario(remote, { runs }))).verified, false);
});

test('real Git: a head that the API names wrongly gets the full run', async () => {
  const remote = buildRemote('wrong-head', 'feature\n');
  const evidence = liveEvidence({
    repository: 'owner/name',
    token: 'invented',
    apiUrl: 'https://api.invalid',
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: async () => [
        pullRequest({ merge_commit_sha: remote.squash, head: headOf(remote.squash) }),
      ],
    }),
    git: (args) => git(remote.checkout, ...args),
  });
  const verdict = await checkTree(remote.squash, evidence);
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /fetched pull request head/);
});

test('an HTTP error of GitHub gets the full run', async () => {
  const remote = buildRemote('http-error', 'feature\n');
  const evidence = liveEvidence({
    repository: 'owner/name',
    token: 'invented',
    apiUrl: 'https://api.invalid',
    fetcher: async () => ({ ok: false, status: 403, json: async () => ({}) }),
    git: (args) => git(remote.checkout, ...args),
  });
  const verdict = await checkTree(remote.squash, evidence);
  assert.equal(verdict.verified, false);
  assert.match(verdict.reason, /403/);
});

test('the command reports "not verified" and exits 0 when its environment is incomplete', () => {
  const outputFile = path.join(scratch, 'github-output.txt');
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_SHA: '', GITHUB_OUTPUT: outputFile },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /verified=false/);
  assert.equal(readFileSync(outputFile, 'utf8'), 'verified=false\n');
});
