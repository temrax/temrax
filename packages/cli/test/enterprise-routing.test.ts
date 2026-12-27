import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { imageDelivery } from '../src/commands/image-delivery.ts';
import { queueSubjectSeams } from '../src/gate-queue-run.ts';
import { EXIT } from '../src/outcome.ts';
import { openVcs } from '../src/pull-vcs.ts';
import { git, NAME } from './support/gate-world.ts';
import { setup } from './support/delivery.ts';
import { gitPath, makeWorld } from './support/world.ts';

const enterprise = 'division.ghe.com';
for (const githubHost of ['github.com', enterprise]) {
  test('image requirements read the QA order from ' + githubHost, async (t) => {
    const { target, row, hostFor } = await setup(t, 'pass', 'main', undefined, githubHost);
    const config = resolveConfig({
      project: JSON.stringify({
        schemaVersion: 10,
        githubHost,
        qa: { required: [{ role: 'qa', paths: 'repository' }] },
      }),
    });
    const requests: string[] = [];
    const result = await imageDelivery(
      {
        ...hostFor([row]),
        github: () => ({
          async run(args) {
            requests.push(args[args.indexOf('--hostname') + 1]!);
            return {
              exit: 0,
              stdout: Buffer.from(JSON.stringify({ title: 'Title', body: 'Body' })),
            };
          },
        }),
      },
      target,
      row,
      row.base,
      config,
      'a'.repeat(64),
      false,
    );
    assert.deepEqual(requests, [githubHost]);
    assert.equal(result.blocked, false, JSON.stringify(result));
  });
}

test('a plain HTTP origin is not an absent origin for API calls', async (t) => {
  const { target, row, hostFor } = await setup(t);
  git(target.repo.repository, [
    'remote',
    'set-url',
    'origin',
    'http://division.ghe.com/team/project.git',
  ]);
  let calls = 0;
  await assert.rejects(
    openVcs(
      {
        ...hostFor([row]),
        github: () => ({
          async run() {
            calls++;
            return { exit: 1, stdout: Buffer.alloc(0) };
          },
        }),
      },
      { vcs: 'github', gh: target.gh },
      target.repo,
      NAME,
    ),
    { code: 'github_host_mismatch' },
  );
  assert.equal(calls, 0);
});

test('both queue jobs check the fetched base before reading the platform entry', async (t) => {
  const world = makeWorld(t, { config: { schemaVersion: 10, githubHost: enterprise } });

  const gitRepo = { git: gitPath(), repository: world.repository };
  const calls: string[] = [];
  const input = queueSubjectSeams({
    git: gitRepo,
    folder: world.root,
    remote: 'https://github.com/' + NAME + '.git',
    name: NAME,
    group: world.candidate,
    base: world.base,
    runner: {
      async run() {
        calls.push('called');
        return { exit: 1, stdout: Buffer.alloc(0) };
      },
    },
  });
  await assert.rejects(input.entry(), { code: 'enterprise_unsupported' });
  assert.deepEqual(calls, []);
});

test('queue-plan checks the supplied repository base when main is public', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 10 },
    candidateFiles: {
      'temrax.config.json': JSON.stringify({ schemaVersion: 10, githubHost: enterprise }),
    },
  });
  const base = world.candidate;
  git(world.repository, ['update-ref', 'refs/remotes/origin/main', world.base]);
  const code = await run(
    [
      'gate',
      'queue-plan',
      '--repository',
      world.repository,
      '--repository-name',
      NAME,
      '--pull-request',
      '7',
      '--base',
      base,
      '--head',
      base,
      '--group',
      base,
      '--run-id',
      '4711',
      '--attempt',
      '1',
      '--workflow-ref',
      NAME + '/.github/workflows/queue-gate.yml@refs/heads/main',
      '--workflow-sha',
      base,
      '--pin-tag',
      'pin-12',
      '--pin-commit',
      base,
      '--out',
      join(world.root, 'plan'),
      '--git',
      gitPath(),
    ],
    world.host,
  );
  assert.equal(code, EXIT.refused, world.lines.at(-1));
  assert.equal(
    JSON.parse(world.lines.at(-1)!).refusal,
    'enterprise_unsupported',
    world.lines.at(-1),
  );
});
