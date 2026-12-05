// Claim 8 at the request of the shard job (`TEMRAX_CI_REQUEST` through `temrax verify --ci-shard`):
// a dispatch record of an unknown version is refused at the command, beside its valid twin, and no
// artifact folder is written. The other request refusals are in `verify-ci-shard.test.ts`; this file
// adds the version. Every name and value is invented; no network, no port.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { actionsApi, githubActionsCi } from '@temrax/ci-github-actions';
import { GitHubStub, repository, step } from '../../ci-github-actions/test/support/github-stub.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld } from './support/world.ts';

const OUT = 'temrax-ci-artifact';
const binding = { repository, workflow: 'temrax-verify.yml', ref: 'main', shards: 2 };

test('claim 8 at the shard job request: an unknown version is refused, the version 1 twin writes its result', async (t) => {
  const world = makeWorld(t, { candidateFiles: { '.gitignore': `${OUT}/\n` } });
  const stub = new GitHubStub();
  stub.branches.set('main', world.candidate);
  const adapter = githubActionsCi(binding, actionsApi(repository, stub), {
    nonce: () => 'c0ffee'.padEnd(32, '0'),
  });
  const record = await adapter.dispatch(world.candidate, ['1', '2', '3'].map(step));
  assert.equal(record.schemaVersion, 1);
  const ciRun = stub.runs.at(-1)!;
  const shard = async (request: string) => {
    rmSync(join(world.repository, OUT), { recursive: true, force: true });
    const exit = await run(['verify', '--ci-shard', '--ci-out', OUT, '--git', gitPath()], {
      ...world.host,
      environment: {
        ...world.host.environment,
        GITHUB_WORKSPACE: world.repository,
        GITHUB_SHA: record.head,
        GITHUB_REPOSITORY: repository,
        GITHUB_RUN_ID: ciRun.id.toString(),
        TEMRAX_CI_REQUEST: request,
        TEMRAX_CI_SHARD: '1',
      },
    });
    return {
      exit,
      line: JSON.parse(world.lines.at(-1)!),
      wrote: existsSync(join(world.repository, OUT)),
    };
  };
  const withVersion = (version: unknown) => JSON.stringify({ ...record, schemaVersion: version });

  // Every unknown version is refused at the command with the request code, before any folder.
  const refused: [string, string][] = [
    ['version 2', withVersion(2)],
    ['version 1000', withVersion(1000)],
    ['version 0', withVersion(0)],
    ['a fractional version', withVersion(1.5)],
    [
      'a version token 1e400',
      JSON.stringify(record).replace('"schemaVersion":1', '"schemaVersion":1e400'),
    ],
    ['a string version', withVersion('1')],
    ['a null version', withVersion(null)],
    [
      'a missing version',
      JSON.stringify(
        Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'schemaVersion')),
      ),
    ],
  ];
  for (const [name, request] of refused) {
    const job = await shard(request);
    assert.deepEqual(
      [job.exit, job.line.refusal, job.wrote],
      [EXIT.refused, 'ci_request_refused', false],
      name,
    );
  }
  // The valid twin, version 1 exactly, writes the shard's result.
  const job = await shard(JSON.stringify(record));
  assert.deepEqual([job.exit, job.line.outcome, job.wrote], [EXIT.domainBlocked, 'blocked', true]);
  const manifest = JSON.parse(readFileSync(join(world.repository, OUT, 'manifest.json'), 'utf8'));
  assert.deepEqual(
    [manifest.schemaVersion, manifest.kind, manifest.head, manifest.shard],
    [1, 'ci-shard-result', record.head, 1],
  );
});
