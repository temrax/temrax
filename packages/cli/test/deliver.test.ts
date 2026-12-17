import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import type { Host } from '../src/host.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { gateWorld, git, NAME, PULL } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { landingAnswer, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';

async function setup(t: TestContext, mode: 'pass' | 'red' | 'observing' | 'moved' = 'pass') {
  const world = await gateWorld(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: {
        evidence: { verify: { effectLevel: mode === 'observing' ? 'observing' : 'required' } },
      },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs':
        "import test from 'node:test';\n" +
        (mode === 'red' ? "test('fails',()=>{throw Error('failed')});" : "test('passes',()=>{});"),
    },
  });
  const { work, head, base } = world;
  git(work, ['branch', '-m', 'feature/first']);
  git(work, ['remote', 'add', 'origin', 'https://github.com/' + NAME + '.git']);
  const row = {
    number: PULL,
    source: NAME,
    target: NAME,
    branch: 'feature/first',
    state: 'open',
    draft: false,
    head,
    base,
    ref: 'main',
  };
  const service = platform({
    read: () =>
      ok(
        pullAnswer(
          {
            headRefOid: head,
            baseRef: { target: { oid: mode === 'moved' ? 'd'.repeat(40) : base } },
          },
          { mergeQueue: null },
        ),
      ),
    landing: (n) => ok(JSON.stringify(landingAnswer(base, head, n === 2))),
    advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
  });
  const hostFor = (rows: unknown): Host => ({
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        if (args[0] === 'api' && args[1] === '--hostname') {
          assert.equal(args[2], 'github.com');
          assert.equal(
            args[3],
            'repos/' + NAME + '/pulls?state=open&per_page=2&head=example-org%3Afeature%2Ffirst',
          );
          return { exit: 0, stdout: Buffer.from(JSON.stringify(rows)) };
        }
        return service.runner.run(args, input, limit);
      },
    }),
  });
  const target = await project(world.host, work, gitPath());
  return { world, service, target, row, hostFor };
}

test('one clean checkout supplies the exact update, without any pasted input', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.command, 'deliver');
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  // The expected pair comes from the two independently committed fixture trees.
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
});

test('ambiguous, foreign, draft or stale pulls stop before executing the project', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  assert.equal(await run(['deliver', '--green', '0'.repeat(64)], world.host), EXIT.refused);
  for (const rows of [
    [],
    [row, row],
    [{ ...row, draft: true }],
    [{ ...row, source: 'another/fork' }],
    [{ ...row, head: world.base }],
    [{ ...row, branch: 'other' }],
    [{ ...row, ref: 'other' }],
  ]) {
    await assert.rejects(
      deliverProject(
        { ...hostFor(rows), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code: 'pull_refused' },
    );
  }
  assert.deepEqual(service.advances(), []);
  git(world.work, ['config', '--add', 'remote.origin.url', 'git@github.com:example-org/one.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, ['config', '--replace-all', 'remote.origin.url', 'https://github.com/../one']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, [
    'config',
    '--replace-all',
    'remote.origin.url',
    'git@github.com:' + NAME + '.git',
  ]);
  assert.equal((await project(world.host, world.work, gitPath())).name, NAME);
  const untrusted = join(world.work, 'candidate-tool');
  writeFileSync(untrusted, 'untrusted');
  await assert.rejects(project(world.host, world.work, untrusted), { code: 'checkout_refused' });
});

for (const mode of ['red', 'observing', 'moved'] as const) {
  test('delivery refuses ' + mode + ' without a platform update', async (t) => {
    const { service, target, row, hostFor } = await setup(t, mode);
    const attempt = deliverProject(hostFor([row]), target);
    if (mode === 'red') assert.equal(await attempt, EXIT.domainBlocked);
    else
      await assert.rejects(attempt, {
        code: mode === 'observing' ? 'delivery_mode' : 'pull_changed',
      });
    assert.deepEqual(service.advances(), []);
  });
}
