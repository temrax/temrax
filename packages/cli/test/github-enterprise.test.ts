// Recorded answers only. Inspect the exact argument vector at the last boundary before gh.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { branchRules, defaultBranchAnswer } from '../../vcs-github/test/support/world.ts';
import { githubCheckout } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { checkoutPull, project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { typedIn } from './support/typed-in.ts';
import { githubSite } from '../src/github-site.ts';
import { EXIT } from '../src/outcome.ts';
import { approvalAccount, openVcs, readPull } from '../src/pull-vcs.ts';
import { orderReader } from '../src/qa-order.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup as qaProject } from './support/qa-world.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const enterprise = 'division.ghe.com';

test(
  'a checkout review reads its order on the confirmed Enterprise host',
  compiledToyOptions(),
  async (t) => {
    const { invoke, respond, stub, requests, order } = await qaProject(
      t,
      false,
      2,
      null,
      undefined,
      undefined,
      true,
      false,
      undefined,
      false,
      undefined,
      undefined,
      'develop',
      undefined,
      false,
      enterprise,
    );
    respond('VERDICT: APPROVE');
    const { exit, line } = await invoke(
      'review',
      'run',
      '--author',
      'gpt',
      '--claude',
      stub.executable,
    );
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    const reads = requests.filter((args) => args[3] === 'repos/' + NAME + '/pulls/7');
    assert.equal(reads.length, 1);
    assert.equal(reads[0]![reads[0]!.indexOf('--hostname') + 1], enterprise);
    assert.ok(stub.calls().some(({ input }) => input.includes(order.body)));
  },
);

test(
  'Enterprise QA and review use the same platform for the order and pull',
  compiledToyOptions(),
  async (t) => {
    const { finish, review, requests, calls, order, invoke, judge } = await qaProject(
      t,
      false,
      2,
      ['src/'],
      undefined,
      undefined,
      false,
      false,
      undefined,
      false,
      undefined,
      undefined,
      'develop',
      undefined,
      false,
      enterprise,
    );
    const title = order.title;
    order.title = ' ';
    const missing = await invoke('qa');
    assert.equal(missing.exit, EXIT.refused);
    assert.equal(missing.line.refusal, 'qa_order_unreadable');
    assert.equal(calls().length, 0);
    order.title = title;
    await finish();
    assert.equal(calls().length, 1);
    assert.ok(calls()[0]!.input.includes(order.body));
    const count = requests.length;
    assert.equal(requests.filter((args) => args[3] === 'repos/' + NAME + '/pulls/7').length, 2);
    await judge();
    assert.equal(requests.filter((args) => args[3] === 'repos/' + NAME + '/pulls/7').length, 3);
    assert.match(await review('Review the change'), /PLAN-MARK/u);
    assert.ok(requests.length > count);
    for (const args of requests) {
      assert.equal(args.filter((arg) => arg === '--hostname').length, 1);
      assert.equal(args[args.indexOf('--hostname') + 1], enterprise);
    }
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
          return {
            exit: 0,
            stdout: Buffer.from(defaultBranchAnswer('main', local('rev-parse', 'HEAD'), NAME)),
          };
        },
      }),
    });
  const repo = { repository, git: gitPath() };
  await assert.rejects(githubSite(repo), /requires a single origin on github\.com/u);
  const mismatch = async () => {
    assert.equal(await init('--repository', repository, '--github-host', enterprise), EXIT.refused);
    const line = JSON.parse(lines.at(-1)!);
    assert.equal(line.refusal, 'github_host_mismatch');
    assert.match(
      line.message,
      new RegExp(`requires a single origin on ${enterprise.replaceAll('.', '\\.')}`, 'u'),
    );
  };
  local('remote', 'remove', 'origin');
  await mismatch();
  local('remote', 'add', 'origin', 'https://' + server + '/' + NAME);
  local('config', '--add', 'remote.origin.url', 'https://github.com/' + NAME);
  await mismatch();
  await assert.rejects(githubSite(repo), /requires a single origin/u);
  local('config', '--unset', 'remote.origin.url', 'github.com');
  await assert.rejects(
    githubSite(repo, {}),
    new RegExp(`--github-host ${server.replaceAll('.', '\\.')}`, 'u'),
  );
  assert.equal(await init('--github-host', enterprise), EXIT.refused);
  assert.match(
    JSON.parse(lines.at(-1)!).message,
    new RegExp(`requires a single origin on ${enterprise.replaceAll('.', '\\.')}`, 'u'),
  );
  for (const invalid of ['https://' + server, server + ':443', server.toUpperCase()]) {
    assert.equal(await init('--github-host', invalid), EXIT.refused);
    const line = JSON.parse(lines.at(-1)!);
    assert.equal(line.refusal, 'invalid_option');
    assert.ok(!line.message.includes(invalid));
  }
  assert.equal(existsSync(file), false);
  assert.equal(setupCalls.length, 0);
  assert.equal(await init('--github-host', server), EXIT.passed, lines.at(-1));
  const config = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(config.schemaVersion, 10);
  assert.equal(config.githubHost, server);
  commit();
  assert.equal(await run(['init', '--repository', repository], host), EXIT.passed, lines.at(-1));
  assert.equal(setupCalls.length, 1);
  assert.deepEqual(setupCalls[0]!.slice(0, 4), ['api', 'graphql', '--hostname', server]);
  local('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await assert.rejects(githubSite(repo, { confirm: enterprise }), /requires a single origin/u);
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
    address(prefix.replace(server, enterprise) + NAME + '.git');
    await assert.rejects(
      project(host, repository, gitPath()),
      /requires a single origin on git\.example\.org/u,
    );
  }
  address('https://' + server + '/' + NAME);
  local('checkout', '-q', '--detach', 'HEAD');
  await assert.rejects(project(host, repository, gitPath()), /detached HEAD.*git switch/u);
  local('checkout', '-q', 'feature');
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
    await assert.rejects(account.currentAccount(), /requires a single origin/u);
    assert.equal(accountRequests.length, 1);
    await assert.rejects(
      project(host, repository, gitPath()),
      /requires a single origin on git\.example\.org/u,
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
  await assert.rejects(githubSite(repo), /requires a single origin/u);
  local('remote', 'add', 'origin', 'git@' + server + ':' + NAME);
  local('config', '--add', 'remote.origin.url', 'git@' + server + ':' + NAME);
  await assert.rejects(githubSite(repo), /requires a single origin/u);
});

test('Enterprise init follows develop, even with main at the same commit', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository);
  const local = (...args: string[]) => git(repository, args);
  local('init', '-q', '--initial-branch=main');
  writeFileSync(join(repository, 'package.json'), '{}');
  local('add', '--all');
  local('commit', '-qm', 'fixture');
  const head = local('rev-parse', 'HEAD');
  local('remote', 'add', 'origin', 'https://' + enterprise + '/' + NAME);
  local('update-ref', 'refs/remotes/origin/develop', head);
  local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  typedIn(t, repository);
  const calls: (readonly string[])[] = [];
  const init = (branch: string, tip = head) =>
    run(['init', '--github-host', enterprise], {
      ...host,
      github: () => ({
        async run(args) {
          calls.push(args);
          return { exit: 0, stdout: Buffer.from(defaultBranchAnswer(branch, tip, NAME)) };
        },
      }),
    });
  const before = readdirSync(repository);
  assert.equal(await init('develop'), EXIT.refused);
  assert.match(lines.at(-1)!, /git switch develop/u);
  local('switch', '-qc', 'develop');
  assert.equal(await init('develop', 'f'.repeat(40)), EXIT.refused);
  assert.match(lines.at(-1)!, /base_changed/u);
  assert.equal(await init('bad name'), EXIT.refused);
  assert.match(lines.at(-1)!, /branch_unsupported/u);
  assert.deepEqual(readdirSync(repository), before);
  assert.equal(await init('develop'), EXIT.passed, lines.at(-1));
  assert.equal(calls.length, 4);
  for (const args of calls)
    assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '--hostname', enterprise]);
  local('add', 'temrax.config.json');
  local('commit', '-qm', 'host');
  local('update-ref', 'refs/remotes/origin/develop', 'HEAD');
  const repo = { repository, git: gitPath() };
  assert.equal((await githubSite(repo)).host, enterprise);
  local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/missing');
  await assert.rejects(githubSite(repo), /Refresh origin\/HEAD/u);
  local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/develop');
  await assert.rejects(githubSite(repo), /Refresh origin\/HEAD/u);
});

for (const pinned of [false, true])
  test('Enterprise team setup refuses before calls or changes, pinned: ' + pinned, async (t) => {
    const { root, host, lines } = makeHost(t);
    const repository = join(root, 'project');
    mkdirSync(repository);
    const local = (...args: string[]) => git(repository, args);
    local('init', '-q', '--initial-branch=develop');
    const file = join(repository, 'temrax.config.json');
    const original = JSON.stringify({ schemaVersion: 10, githubHost: enterprise });
    if (pinned) writeFileSync(file, original);
    writeFileSync(join(repository, 'package.json'), '{}');
    local('add', '--all');
    local('commit', '-qm', 'fixture');
    local('remote', 'add', 'origin', 'https://' + enterprise + '/' + NAME);
    local('update-ref', 'refs/remotes/origin/develop', 'HEAD');
    local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
    typedIn(t, repository);
    let calls = 0;
    const observed = {
      ...host,
      github: () => ({
        async run() {
          calls++;
          return { exit: 1, stdout: Buffer.alloc(0) };
        },
      }),
    };
    const listing = () =>
      readdirSync(repository, { recursive: true })
        .filter((path) => !/^\.git[\\/]/u.test(String(path)))
        .sort();
    const before = listing();
    for (const options of [[], ['--repository', repository]]) {
      assert.equal(
        await run(['init', ...options, '--team', '--owner', '@acme/backend'], observed),
        EXIT.refused,
      );
      assert.equal(JSON.parse(lines.at(-1)!).refusal, 'team_check_host');
      assert.match(lines.at(-1)!, /The team check works on github\.com only/u);
      assert.equal(calls, 0);
      assert.deepEqual(listing(), before);
      if (pinned) assert.equal(readFileSync(file, 'utf8'), original);
    }
  });

test('Enterprise refuses another target and a stale default before a write', async (t) => {
  const { target, hostFor, row, remote, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    enterprise,
  );
  const host = hostFor([row]);
  row.ref = 'main';
  await assert.rejects(checkoutPull(host, target, 'deliver'), { code: 'pull_refused' });
  const vcs = await openVcs(host, { vcs: 'github', gh: target.gh }, target.repo, NAME);
  row.ref = 'develop';
  remote.main = 'main';
  await assert.rejects(vcs.readTarget(row.number), { reason: 'wrong_target' });
  await assert.rejects(checkoutPull(host, target, 'deliver'), { code: 'wrong_target' });
  assert.equal(service.advances().length, 0);
});

test('a new default tip must still authorize the host before reading the pull', async (t) => {
  const { target, hostFor, row, remote } = await setup(t, 'pass', 'develop', undefined, enterprise);
  const source = hostFor([row]);
  const runner = source.github!(target.gh);
  let reads = 0;
  const host: typeof source = {
    ...source,
    github: () => ({
      run(args, input, limit) {
        if (
          args[3]?.startsWith('repos/' + NAME + '/pulls?') ||
          args.some((arg) => arg.includes('pullRequest('))
        )
          reads++;
        return runner.run(args, input, limit);
      },
    }),
  };
  const dir = target.repo.repository;
  const local = (...args: string[]) => git(dir, args).trim();
  local('checkout', '-q', '--detach', row.base);
  const pin = (githubHost: string) => {
    writeFileSync(
      join(dir, 'temrax.config.json'),
      JSON.stringify({ schemaVersion: 10, githubHost }),
    );
    local('add', 'temrax.config.json');
    local('commit', '-qm', 'Update settings');
    remote.tip = local('rev-parse', 'HEAD');
  };
  const explicit = () =>
    readPull(host, { vcs: 'github', gh: target.gh }, target.repo, NAME, row.number);
  remote.tip = 'd'.repeat(40);
  await assert.rejects(explicit(), { code: 'github_host_unavailable' });
  pin('git.example.org');
  await assert.rejects(explicit(), { code: 'github_host_mismatch' });
  await assert.rejects(checkoutPull(host, target, 'qa'), { code: 'github_host_mismatch' });
  assert.equal(reads, 0);
  pin(enterprise);
  assert.equal((await checkoutPull(host, target, 'qa')).base, remote.tip);
  assert.equal(reads, 1);
  assert.equal((await explicit()).pull.base, remote.tip);
  assert.equal(reads, 2);
});

test('queue checks read the supplied base of a local mirror before any platform call', async (t) => {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'mirror');
  mkdirSync(repository);
  const local = (...args: string[]) => git(repository, args).trim();
  local('init', '-q', '--initial-branch=main');
  const config = join(repository, 'temrax.config.json');
  writeFileSync(config, JSON.stringify({ schemaVersion: 10, githubHost: enterprise }));
  local('add', '--all');
  local('commit', '-qm', 'Pinned');
  const base = local('rev-parse', 'HEAD');
  writeFileSync(config, JSON.stringify({ schemaVersion: 10 }));
  local('commit', '-qam', 'Public');
  const current = local('rev-parse', 'HEAD');
  local('commit', '--allow-empty', '-qm', 'Group');
  const group = local('rev-parse', 'HEAD');
  for (const command of ['queue-plan', 'queue-run']) {
    for (const commit of [base, current]) {
      let calls = 0;
      const args = [
        'gate',
        command,
        '--remote',
        repository,
        '--base',
        commit,
        '--group',
        group,
        '--repository-name',
        NAME,
        '--gh',
        gitPath(),
        '--attempt',
        '1',
        '--out',
        join(root, command + commit),
        ...(command === 'queue-run'
          ? ['--run', '12', '--enforcing', 'scripts/ci/']
          : [
              '--run-id',
              '12',
              '--workflow-ref',
              NAME + '/.github/workflows/queue-gate.yml@refs/heads/main',
              '--workflow-sha',
              group,
              '--pin-tag',
              'pin-1',
              '--pin-commit',
              group,
            ]),
      ];
      const exit = await run(args, {
        ...host,
        github: () => ({
          async run() {
            calls++;
            return { exit: 1, stdout: Buffer.alloc(0) };
          },
        }),
      });
      if (commit === base) {
        assert.equal(calls, 0, command);
        assert.equal(exit, EXIT.refused);
        assert.match(lines.at(-1)!, /queue server check is unavailable/);
      } else assert.equal(calls, 1, lines.at(-1));
    }
  }
});

test('Enterprise looks up closed pulls only on the pinned host', async (t) => {
  const { target, hostFor, row, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    enterprise,
  );
  let closed = 0;
  const host = hostFor(
    [],
    [{ ...row, state: 'closed', merged: '2025-01-01T00:00:00Z', commit: row.head }],
    () => {
      closed++;
    },
  );
  await assert.rejects(checkoutPull(host, target, 'deliver'), /already merged/u);
  assert.equal(closed, 1);
  assert.equal(service.advances().length, 0);
});

test('Enterprise delivery, gate, doctor, QA order, queue plan and observation use one host', async (t) => {
  const { world, target, hostFor, row, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    enterprise,
  );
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
                squashMergeAllowed: true,
                mergeCommitAllowed: true,
                rebaseMergeAllowed: true,
                mergeQueue: null,
                defaultBranchRef: {
                  name: 'develop',
                  target: { oid: row.base },
                  ...branchRules(),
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
  assert.equal(service.advances()[0]!.variables.ref, 'refs/heads/develop');
  // The bound delivery still makes exactly six GraphQL calls.
  assert.equal(calls.filter((args) => args[1] === 'graphql').length, 6);
  const beforeOrder = calls.length;
  const choice = { vcs: 'github', gh: target.gh } as const;
  const vcs = await openVcs(host, choice, target.repo, NAME);
  assert.equal(calls.length, beforeOrder + 1);
  assert.ok(calls[beforeOrder]!.some((arg) => arg.includes('nameWithOwner')));
  assert.ok(await orderReader(host, choice, NAME, vcs, target.repo)(row.number));
  t.mock.method(process, 'cwd', () => world.work);
  const beforeDoctor = calls.length;
  await run(['doctor', '--vcs', 'github', '--repository-name', NAME, '--gh', target.gh], host);
  const report = JSON.parse(world.world.lines.at(-1)!);
  const check = report.checks?.find((entry: { id: string }) => entry.id === 'vcs.github.settings');
  assert.equal(check?.status, 'passed', JSON.stringify(check ?? report.refusal));
  assert.equal(check.detail.actionsApp, 'unknown');
  assert.equal(check.detail.target, 'develop');
  assert.equal(check.detail.path, 'fast-forward');
  assert.deepEqual(
    calls.slice(beforeDoctor).map((args) => args[1]),
    ['--hostname', 'graphql'],
  );
  assert.equal(calls.filter((args) => args[1] !== 'graphql').length, 3);
  // Six for delivery, one for the separate order adapter's default branch and one for doctor.
  assert.equal(calls.filter((args) => args[1] === 'graphql').length, 8);
  const beforePlan = calls.length;
  const base = row.base;
  const plan = await run(
    [
      'gate',
      'queue-plan',
      '--repository',
      world.work,
      '--repository-name',
      NAME,
      '--pull-request',
      String(row.number),
      '--base',
      base,
      '--head',
      row.head,
      '--group',
      row.head,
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
      join(world.world.root, 'plan'),
      '--git',
      gitPath(),
    ],
    host,
  );
  assert.equal(plan, EXIT.refused, world.world.lines.at(-1));
  assert.equal(
    JSON.parse(world.world.lines.at(-1)!).refusal,
    'enterprise_unsupported',
    world.world.lines.at(-1),
  );
  assert.equal(calls.length, beforePlan);
  const merged = git(world.work, [
    'commit-tree',
    row.head + '^{tree}',
    '-p',
    base,
    '-m',
    'TOY.1 Delivery (#' + row.number + ')',
  ]);
  git(world.work, ['update-ref', 'refs/remotes/origin/develop', merged]);
  const observed = await run(
    [
      'observe',
      '--repository',
      world.work,
      '--main',
      'refs/remotes/origin/develop',
      '--delivery-pattern',
      '^TOY[.][0-9]+$',
      '--github-repository',
      NAME,
    ],
    host,
  );
  assert.equal(observed, EXIT.passed, world.world.lines.at(-1));
  assert.ok(
    calls.slice(beforePlan).some((args) => args[1] === 'graphql'),
    world.world.lines.at(-1),
  );
  for (const args of calls) {
    assert.equal(args.filter((a) => a === '--hostname').length, 1);
    assert.equal(args[args.indexOf('--hostname') + 1], enterprise);
  }
});
