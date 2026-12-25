// Recorded answers only. Inspect the exact argument vector at the last boundary before gh.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { githubCheckout } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { typedIn } from './support/typed-in.ts';
import { githubSite } from '../src/github-site.ts';
import { EXIT } from '../src/outcome.ts';
import { approvalAccount, openVcs } from '../src/pull-vcs.ts';
import { orderReader } from '../src/qa-order.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup as qaProject } from './support/qa-world.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';

const enterprise = 'division.ghe.com';

test(
  'Enterprise QA and review use the same platform for the order, pull and account',
  compiledToyOptions(),
  async (t) => {
    const { finish, review, requests } = await qaProject(
      t,
      false,
      2,
      ['src/'],
      undefined,
      undefined,
      false,
      false,
      enterprise,
    );
    await finish();
    const count = requests.length;
    assert.ok(count >= 2);
    assert.match(await review('Review the change'), /PLAN-MARK/u);
    assert.ok(requests.length > count);
    for (const args of requests) assert.equal(args[args.indexOf('--hostname') + 1], enterprise);
  },
);

test('Enterprise init confirms the host once and only the default branch can change it', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository);
  const local = (...args: string[]) => git(repository, args);
  local('init', '-q', '--initial-branch=main');
  writeFileSync(join(repository, 'package.json'), '{}');
  const commit = () => {
    local('add', '--all');
    local('commit', '-qm', 'fixture');
  };
  commit();
  const file = join(repository, 'temrax.config.json');
  const server = 'git.example.org';
  local('remote', 'add', 'origin', 'https://' + server + '/' + NAME);
  const setupCalls: (readonly string[])[] = [];
  typedIn(t, repository);
  const init = (...args: string[]) =>
    run(['init', ...args], {
      ...host,
      github: () => ({
        async run(argv) {
          setupCalls.push(argv);
          return { exit: 0, stdout: Buffer.from(JSON.stringify(local('rev-parse', 'HEAD'))) };
        },
      }),
    });
  const repo = { repository, git: gitPath() };
  await assert.rejects(githubSite(repo), /Expected a single origin on github\.com/);
  local('config', '--add', 'remote.origin.url', 'https://github.com/' + NAME);
  await assert.rejects(githubSite(repo), /Expected a single origin/);
  local('config', '--unset', 'remote.origin.url', 'github.com');
  assert.equal(await init(), EXIT.refused);
  assert.ok(lines.at(-1)!.includes('--github-host ' + server));
  assert.equal(await init('--github-host', enterprise), EXIT.refused);
  assert.equal(existsSync(file), false);
  assert.equal(setupCalls.length, 0);
  assert.equal(await init('--github-host', server), EXIT.passed, lines.at(-1));
  const config = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(config.schemaVersion, 10);
  assert.equal(config.githubHost, server);
  commit();
  assert.equal(await run(['init', '--repository', repository], host), EXIT.passed, lines.at(-1));
  assert.equal(setupCalls.length, 1);
  assert.deepEqual(setupCalls[0]!.slice(0, 3), ['api', '--hostname', server]);
  local('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await assert.rejects(githubSite(repo, { confirm: enterprise }), /Expected a single origin/);
  local('switch', '-qc', 'feature');
  writeFileSync(file, JSON.stringify({ ...config, githubHost: enterprise }));
  commit();
  const address = (url: string) => local('remote', 'set-url', 'origin', url);
  for (const prefix of [
    'https://' + server + '/',
    'git@' + server + ':',
    'ssh://git@' + server + '/',
  ]) {
    address(prefix + NAME + '.git');
    assert.equal((await githubCheckout(repo, server))?.name, NAME);
    assert.equal(await githubCheckout(repo, enterprise), null);
    assert.equal((await project(host, repository, gitPath())).githubHost, server);
  }
  const accountRequests: (readonly string[])[] = [];
  const account = approvalAccount(
    {
      ...host,
      github: () => ({
        async run(args) {
          accountRequests.push(args);
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: 'example-member' } } })),
          };
        },
      }),
    },
    { vcs: 'github', gh: gitPath() },
    repo,
  );
  assert.equal(await account.currentAccount(), 'example-member');
  assert.equal(accountRequests.length, 1);
  assert.deepEqual(accountRequests[0]!.slice(0, 4), ['api', 'graphql', '--hostname', server]);
  const app = { vcs: 'github', appId: 1, privateKeyPath: 'unused' } as const;
  await assert.rejects(openVcs(host, app, repo, NAME), /GitHub App is unavailable/);
  const remote = ['--remote', 'https://' + server + '/' + NAME];
  const sha = 'a'.repeat(40);
  const plan = ['gate', 'queue-plan', '--repository-name', NAME, '--base', sha, '--group', sha];
  for (const args of [
    ['gate', 'queue-run', ...remote],
    [...plan, ...remote, '--gh', gitPath()],
    [
      ...plan,
      '--repository',
      repository,
      '--pull-request',
      '7',
      '--head',
      sha,
      '--run-id',
      '12',
      '--attempt',
      '1',
      '--workflow-ref',
      NAME + '/.github/workflows/queue-gate.yml@refs/heads/main',
      '--workflow-sha',
      sha,
      '--pin-tag',
      'pin-1',
      '--pin-commit',
      sha,
      '--out',
      join(root, 'plan'),
    ],
  ]) {
    assert.equal(await run(args, host), EXIT.refused);
    assert.match(lines.at(-1)!, /queue server check is unavailable/);
  }
  for (const other of [
    enterprise,
    'github.com',
    server + '.elsewhere',
    'other.example.org',
    server + ':443',
  ]) {
    address('https://' + other + '/' + NAME);
    await assert.rejects(account.currentAccount(), /Expected a single origin/);
    assert.equal(accountRequests.length, 1);
    await assert.rejects(
      project(host, repository, gitPath()),
      /Expected a single origin on git\.example\.org/,
    );
  }
  address('git@' + server + ':' + NAME);
  for (const [extra, refusal] of [
    [teamProject, /Team mode is unavailable/],
    [{ delivery: teamProject.delivery }, /queue server check is unavailable/],
  ] as const) {
    writeFileSync(file, JSON.stringify({ schemaVersion: 10, githubHost: server, ...extra }));
    commit();
    local('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await assert.rejects(githubSite(repo), refusal);
  }
  local('update-ref', 'refs/remotes/origin/main', 'refs/heads/main');
  local('remote', 'remove', 'origin');
  await assert.rejects(githubSite(repo), /Expected a single origin/);
  local('remote', 'add', 'origin', 'git@' + server + ':' + NAME);
  local('config', '--add', 'remote.origin.url', 'git@' + server + ':' + NAME);
  await assert.rejects(githubSite(repo), /Expected a single origin/);
});

test('Enterprise delivery, gate, doctor and QA order send every call to the configured host', async (t) => {
  const { world, target, hostFor, row, service } = await setup(t, 'pass', false, enterprise);
  const source = hostFor([row]);
  const runner = source.github!(target.gh);
  const calls: (readonly string[])[] = [];
  const reply = (body: unknown) => ({ exit: 0, stdout: Buffer.from(JSON.stringify(body)) });
  const host: typeof source = {
    ...source,
    github: () => ({
      async run(args, input, limit) {
        calls.push(args);
        if (args.includes('/user')) return reply(null);
        if (args.some((arg) => arg.includes('viewerPermission') && !arg.includes('pullRequest')))
          return reply({
            data: {
              repository: {
                viewerPermission: 'ADMIN',
                mergeQueue: null,
                defaultBranchRef: {
                  name: 'main',
                  target: { oid: row.base },
                  branchProtectionRule: null,
                  refUpdateRule: null,
                  rules: { totalCount: 0 },
                },
              },
            },
          });
        if (args.includes('repos/' + NAME + '/pulls/' + row.number))
          return reply({ title: 'Test', body: 'Order' });
        return runner.run(args, input, limit);
      },
    }),
  };
  assert.equal(await deliverProject(host, target), EXIT.passed, world.world.lines.at(-1));
  assert.equal(service.advances().length, 1);
  const choice = { vcs: 'github', gh: target.gh } as const;
  const vcs = await openVcs(host, choice, target.repo, NAME);
  assert.ok(await orderReader(host, choice, NAME, vcs, target.repo)(row.number));
  t.mock.method(process, 'cwd', () => world.work);
  await run(['doctor', '--vcs', 'github', '--repository-name', NAME, '--gh', target.gh], host);
  const report = JSON.parse(world.world.lines.at(-1)!);
  const check = report.checks?.find((entry: { id: string }) => entry.id === 'vcs.github.settings');
  assert.equal(check?.status, 'passed', JSON.stringify(check ?? report.refusal));
  assert.equal(check.detail.actionsApp, 'unknown');
  assert.equal(calls.filter((args) => args[1] !== 'graphql').length, 3);
  assert.equal(calls.filter((args) => args[1] === 'graphql').length, service.calls.length + 1);
  for (const args of calls) {
    assert.equal(args.filter((a) => a === '--hostname').length, 1);
    assert.equal(args[args.indexOf('--hostname') + 1], enterprise);
  }
});
