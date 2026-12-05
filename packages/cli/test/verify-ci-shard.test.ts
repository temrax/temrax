// `temrax verify --ci-shard` as the dispatched workflow runs it, end to end against an invented
// GitHub (no network, no process of `gh`, no live dispatch): the adapter dispatches the obligations,
// each shard job reads its request and the CI variables exactly and writes its artifact folder, and
// the collection reads the archived folders back. The shard job executes nothing, so every
// obligation is `blocked` and the run is never green; a request, a variable or a checkout that does
// not belong is refused before anything is written. Every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { actionsApi, artifactName, githubActionsCi } from '@temrax/ci-github-actions';
import {
  archiveFolder,
  GitHubStub,
  memoryStore,
  repository,
  step,
} from '../../ci-github-actions/test/support/github-stub.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';

const STEPS = ['1', '2', '3'].map(step);
const OUT = 'temrax-ci-artifact';
const binding = { repository, workflow: 'temrax-verify.yml', ref: 'main', shards: 2 };

/** A world whose candidate the invented GitHub's branch points at, and one dispatched run. */
async function dispatchedWorld(t: TestContext, setup?: (world: World) => string) {
  const world = makeWorld(t, {
    candidateFiles: { '.gitignore': `${OUT}/\n`, 'tracked-entry': 'invented\n' },
  });
  const stub = new GitHubStub();
  // The head dispatched: the candidate, or what `setup` committed on it.
  const dispatchedHead = setup?.(world) ?? world.candidate;
  stub.branches.set('main', dispatchedHead);
  // The invented GitHub runs every dispatch at the branch's head.
  const adapter = githubActionsCi(binding, actionsApi(repository, stub), {
    nonce: () => 'c0ffee'.padEnd(32, '0'),
  });
  const record = await adapter.dispatch(dispatchedHead, STEPS);
  const ciRun = stub.runs.at(-1)!;
  assert.equal(ciRun.head, dispatchedHead);
  const variables = (index: number, change: Record<string, string | undefined> = {}) => ({
    ...world.host.environment,
    GITHUB_WORKSPACE: world.repository,
    GITHUB_SHA: record.head,
    GITHUB_REPOSITORY: repository,
    GITHUB_RUN_ID: ciRun.id.toString(),
    TEMRAX_CI_REQUEST: JSON.stringify(record),
    TEMRAX_CI_SHARD: String(index),
    ...change,
  });
  /** One shard job; returns its exit and whether it wrote the artifact folder. */
  const shard = async (
    index: number,
    change: Record<string, string | undefined> = {},
    argv: readonly string[] = ['--ci-out', OUT, '--git', gitPath()],
  ) => {
    rmSync(join(world.repository, OUT), { recursive: true, force: true });
    const exit = await run(['verify', '--ci-shard', ...argv], {
      ...world.host,
      environment: variables(index, change),
    });
    return {
      exit,
      line: JSON.parse(world.lines.at(-1)!),
      wrote: existsSync(join(world.repository, OUT)),
    };
  };
  return { world, stub, adapter, record, ciRun, shard };
}

test('each shard job binds its request and reports its obligations blocked; the run is never green', async (t) => {
  const { world, stub, adapter, record, ciRun, shard } = await dispatchedWorld(t);
  for (const index of [1, 2]) {
    const job = await shard(index);
    assert.equal(job.exit, EXIT.domainBlocked);
    assert.deepEqual(
      [job.line.outcome, job.line.reason, job.line.shard, job.line.obligations],
      ['blocked', 'execution_unavailable', index, record.shards[index - 1]!.length],
    );
    // The operator reads plainly that nothing ran.
    assert.match(job.line.message, /^CI execution is not available yet: no step of this shard ran/);
    // The workflow uploads the folder as the shard's artifact.
    stub.addArtifact(
      ciRun,
      artifactName(record.nonce, index),
      archiveFolder(join(world.repository, OUT)),
    );
  }
  ciRun.status = 'completed';
  ciRun.conclusion = 'failure';
  const store = memoryStore();
  const collected = await adapter.collect(record, store);
  assert.equal(collected.state, 'completed');
  if (collected.state !== 'completed') return;
  assert.equal(collected.green, false);
  assert.deepEqual(
    collected.obligations.map((entry) => [entry.step, entry.outcome, entry.reason, entry.evidence]),
    [...STEPS].sort().map((id) => [id, 'blocked', 'reported_blocked', []]),
  );
  assert.equal(store.entries.size, 0, 'no evidence was collected');
});

test('a result attributed to another run is refused at collection', async (t) => {
  const { world, stub, adapter, record, ciRun, shard } = await dispatchedWorld(t);
  for (const index of [1, 2]) {
    // The job claims a run other than the one GitHub ran it in.
    const job = await shard(index, index === 2 ? { GITHUB_RUN_ID: '12345' } : {});
    assert.equal(job.exit, EXIT.domainBlocked);
    stub.addArtifact(
      ciRun,
      artifactName(record.nonce, index),
      archiveFolder(join(world.repository, OUT)),
    );
  }
  ciRun.status = 'completed';
  ciRun.conclusion = 'failure';
  await assert.rejects(
    adapter.collect(record, memoryStore()),
    (error) => error instanceof CiRefusal && error.code === 'result_mismatch',
  );
});

test('a request, a CI variable or a checkout that does not belong is refused and nothing is written', async (t) => {
  const { world, record, shard } = await dispatchedWorld(t);
  const alias = join(world.root, 'alias');
  symlinkSync(world.repository, alias, 'junction');
  const other = { ...record, head: 'b2'.repeat(20) };
  const refused: [string, number, Record<string, string | undefined>, string][] = [
    ['another head', 1, { GITHUB_SHA: 'b2'.repeat(20) }, 'ci_unbound'],
    ['another repository', 1, { GITHUB_REPOSITORY: 'toy-owner/other-repo' }, 'ci_unbound'],
    [
      'a request for another head',
      1,
      { TEMRAX_CI_REQUEST: JSON.stringify(other), GITHUB_SHA: other.head },
      'ci_unbound',
    ],
    ['a shard the record does not have', 3, {}, 'ci_request_refused'],
    ['shard zero', 0, {}, 'ci_environment'],
    ['a shard with a sign', 1, { TEMRAX_CI_SHARD: '+1' }, 'ci_environment'],
    [
      'a request cut short',
      1,
      { TEMRAX_CI_REQUEST: JSON.stringify(record).slice(0, 40) },
      'ci_request_refused',
    ],
    [
      'a request with an extra key',
      1,
      { TEMRAX_CI_REQUEST: JSON.stringify({ ...record, extra: 1 }) },
      'ci_request_refused',
    ],
    ['no request', 1, { TEMRAX_CI_REQUEST: undefined }, 'ci_environment'],
    ['a short head', 1, { GITHUB_SHA: record.head.slice(0, 12) }, 'ci_environment'],
    ['a run that is no number', 1, { GITHUB_RUN_ID: '12a' }, 'ci_environment'],
    ['a relative workspace', 1, { GITHUB_WORKSPACE: 'repository' }, 'ci_environment'],
    // The workspace as written must be the one the operating system resolves: a `..` or a link on
    // the way would let Git and the artifact folder see different folders.
    [
      'a workspace through a parent step',
      1,
      { GITHUB_WORKSPACE: `${world.repository}${sep}..${sep}repository` },
      'ci_environment',
    ],
    ['a workspace through a link', 1, { GITHUB_WORKSPACE: alias }, 'ci_environment'],
  ];
  for (const [name, index, change, code] of refused) {
    const job = await shard(index, change);
    assert.deepEqual([job.exit, job.line.refusal, job.wrote], [EXIT.refused, code, false], name);
  }
  for (const [name, argv] of [
    ['a path as folder', ['--ci-out', 'a/b', '--git', gitPath()]],
    ['the parent folder', ['--ci-out', '..', '--git', gitPath()]],
    ['no folder', ['--git', gitPath()]],
    ['an unknown option', ['--ci-out', OUT, '--repository', world.repository]],
  ] as const) {
    const job = await shard(1, {}, argv);
    assert.deepEqual([job.exit, job.wrote], [EXIT.refused, false], name);
  }
  // An entry of the tree at the folder's name is never written through.
  const entry = await shard(1, {}, ['--ci-out', 'tracked-entry', '--git', gitPath()]);
  assert.deepEqual([entry.exit, entry.line.refusal], [EXIT.refused, 'ci_unbound']);
  assert.equal(readFileSync(join(world.repository, 'tracked-entry'), 'utf8'), 'invented\n');
  // The checkout must be exactly the dispatched head's tree.
  writeFileSync(join(world.repository, 'stray.txt'), 'invented\n');
  assert.deepEqual(
    [(await shard(1)).exit, (await shard(1)).line.refusal],
    [EXIT.refused, 'ci_unbound'],
  );
  rmSync(join(world.repository, 'stray.txt'));
  execFileSync(gitPath(), ['-C', world.repository, 'checkout', '--quiet', '--detach', world.base], {
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  });
  assert.equal((await shard(1)).line.refusal, 'ci_unbound');
  // The valid twin writes the shard's result.
  execFileSync(
    gitPath(),
    ['-C', world.repository, 'checkout', '--quiet', '--detach', world.candidate],
    {
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    },
  );
  const job = await shard(1);
  assert.deepEqual([job.exit, job.wrote], [EXIT.domainBlocked, true]);
  const manifest = JSON.parse(readFileSync(join(world.repository, OUT, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    [manifest.head, manifest.nonce, manifest.shard, manifest.obligations.length],
    [record.head, record.nonce, 1, record.shards[0]!.length],
  );
});

test(
  'a link the dispatched tree holds at the folder name is never written through',
  { skip: process.platform === 'win32' ? 'a link in a Git tree needs POSIX links' : false },
  async (t) => {
    let outside = '';
    const { world, shard } = await dispatchedWorld(t, (world) => {
      outside = join(world.root, 'outside');
      mkdirSync(outside);
      symlinkSync('../outside', join(world.repository, 'linked-out'));
      const git = (args: string[]) =>
        execFileSync(gitPath(), ['-C', world.repository, ...args], {
          encoding: 'utf8',
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 'Example Author',
            GIT_AUTHOR_EMAIL: 'author@example.invalid',
            GIT_COMMITTER_NAME: 'Example Author',
            GIT_COMMITTER_EMAIL: 'author@example.invalid',
          },
        }).trim();
      git(['add', 'linked-out']);
      git(['commit', '--quiet', '--message', 'invented link']);
      return git(['rev-parse', 'HEAD']);
    });
    const job = await shard(1, {}, ['--ci-out', 'linked-out', '--git', gitPath()]);
    assert.deepEqual([job.exit, job.line.refusal], [EXIT.refused, 'ci_unbound']);
    assert.deepEqual(readdirSync(outside), [], 'nothing was written outside the checkout');
    assert.ok(lstatSync(join(world.repository, 'linked-out')).isSymbolicLink());
  },
);
