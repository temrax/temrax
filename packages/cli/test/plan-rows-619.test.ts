import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import type { GhRunner } from '@temrax/ci-github-actions';
import { resolveConfig } from '@temrax/core/config';
import type { ObservationReport } from '@temrax/observer';
import { readQueueSettings, teamEvent } from '@temrax/vcs-github';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import {
  configured,
  fakeGh,
  ok,
  ORG_RULESET,
  PATHS,
  REPO_RULESET,
  repositoryRules,
  rulesAnswer,
  statusChecksRule,
} from '../../vcs-github/test/support/settings-answers.ts';
import { branchRules, defaultBranchAnswer } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { fetchTeam } from '../src/commands/team-git.ts';
import { checkoutPull } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { platformChecks } from '../src/doctor-vcs.ts';
import { checkTipHost, githubSite, teamHostMessage } from '../src/github-site.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { readPull } from '../src/pull-vcs.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { git as historyGit, MAIN, observed, PATTERN } from './support/observed.ts';
import { setup as qaWorld } from './support/qa-world.ts';
import { mergedPull } from './support/timing-pull.ts';
import { typedIn } from './support/typed-in.ts';
import { gitPath, makeHost, makeWorld } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const site = 'division.ghe.com';
const versions = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
function localProject(t: TestContext, server = site) {
  const world = makeHost(t);
  const repository = join(world.root, 'repo');
  mkdirSync(repository);
  const local = (...args: string[]) => git(repository, args);
  local('init', '-q', '--initial-branch=main');
  local('config', 'core.autocrlf', 'false');
  local('remote', 'add', 'origin', 'https://' + server + '/' + NAME);
  const config = join(repository, 'temrax.config.json');
  writeFileSync(join(repository, 'package.json'), '{}');
  const commit = () => {
    local('add', '--all');
    local('commit', '--allow-empty', '-qm', 'State');
    return local('rev-parse', 'HEAD');
  };
  const head = commit();
  const snapshot = () =>
    readdirSync(repository, { recursive: true, encoding: 'utf8', withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          !entry.parentPath.slice(repository.length).split(/[\\/]/u).includes('.git'),
      )
      .map((entry) => [entry.name, readFileSync(join(entry.parentPath, entry.name), 'utf8')]);
  return {
    ...world,
    repo: { repository, git: gitPath() },
    repository,
    config,
    local,
    head,
    commit,
    snapshot,
  };
}

test('a project without a pin stays on the public service across versions', async (t) => {
  const { config, commit, repo } = localProject(t, 'github.com');
  for (const schemaVersion of versions) {
    writeFileSync(config, JSON.stringify({ schemaVersion }));
    commit();
    assert.equal((await githubSite(repo)).host, 'github.com');
  }
});

test('the chosen default needs consent and an up-to-date checkout before setup writes', async (t) => {
  const { repository, config, host, local, head, snapshot, lines, commit, repo } = localProject(t);
  local('update-ref', 'refs/remotes/origin/develop', head);
  local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  typedIn(t, repository);
  const calls: string[][] = [];
  const { terminal: _terminal, ...plain } = host;
  const init = async (branch: string, tip: string, ...flags: string[]) => {
    const begin = calls.length;
    const exit = await run(['init', ...flags], {
      ...plain,
      github: () => ({
        async run(args) {
          calls.push([...args]);
          return { exit: 0, stdout: Buffer.from(defaultBranchAnswer(branch, tip, NAME)) };
        },
      }),
    });
    return { exit, line: JSON.parse(lines.at(-1)!), sent: calls.slice(begin) };
  };
  const before = snapshot();
  await assert.rejects(githubSite(repo, {}), (error: unknown) => {
    assert.equal((error as { code?: unknown }).code, 'github_host_confirmation');
    assert.ok(error instanceof Error && error.message.includes(site));
    return true;
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(snapshot(), before);
  const successor = local('commit-tree', head + '^{tree}', '-p', head, '-m', 'Successor');
  for (const [branch, tip, reason] of [
    ['develop', head, 'base_changed'],
    ['develop', successor, 'base_changed'],
    ['bad name', head, 'branch_unsupported'],
    ['develop', head, null],
  ] as const) {
    if (tip === successor) local('switch', '-qc', 'develop');
    const { exit, line, sent } = await init(branch, tip, '--github-host', site);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.slice(0, 4), ['api', 'graphql', '--hostname', site]);
    assert.ok(sent[0]!.some((x) => x.includes('nameWithOwner')));
    if (reason) {
      assert.equal(exit, EXIT.refused);
      assert.equal(line.refusal, reason);
      assert.deepEqual(snapshot(), before);
    } else assert.equal(exit, EXIT.passed, JSON.stringify(line));
  }
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).githubHost, site);
  local('update-ref', 'refs/remotes/origin/develop', commit());
  assert.equal((await githubSite(repo)).host, site);
});

test('repeat setup preserves the exact command file and refuses invalid documents in place', async (t) => {
  const { repository, config, host, lines, commit, snapshot } = localProject(t);
  const init = async (...args: string[]) => {
    const exit = await run(['init', '--repository', repository, ...args], host);
    return { exit, line: JSON.parse(lines.at(-1)!) };
  };
  const first = await init(
    '--github-host',
    site,
    '--test-command',
    'make test',
    '--test-reports',
    'out/*.xml',
  );
  assert.equal(first.exit, EXIT.passed, JSON.stringify(first.line));
  const original = JSON.parse(readFileSync(config, 'utf8'));
  const valid = JSON.stringify(original, null, 4).replaceAll('\n', '\r\n') + '\r\n';
  original.evidence.stack.commands = [];
  for (const value of [valid, '{', JSON.stringify(original)]) {
    writeFileSync(config, value);
    commit();
    const before = snapshot();
    const { exit, line } = await init();
    assert.equal(exit, value === valid ? EXIT.passed : EXIT.refused, JSON.stringify(line));
    if (value !== valid) assert.equal(line.refusal, 'init_conflict');
    assert.deepEqual(snapshot(), before);
    assert.equal(readFileSync(config, 'utf8'), value);
  }
});

test('neither team policy can be used with Enterprise and removing it restores personal use', async (t) => {
  const { repo, config, commit } = localProject(t);
  const valid = { schemaVersion: 10, githubHost: site };
  for (const teamCheck of ['workflow-pr', 'workflow-queue']) {
    writeFileSync(config, JSON.stringify({ ...valid, teamCheck }));
    commit();
    await assert.rejects(githubSite(repo), { code: 'team_check_host', message: teamHostMessage });
    writeFileSync(config, JSON.stringify(valid));
    commit();
    assert.equal((await githubSite(repo)).host, site);
  }
});

test('team checkout and team setup leave all inputs unchanged on Enterprise', async (t) => {
  const { repo, config, commit, host, repository, lines, snapshot } = localProject(t);
  writeFileSync(config, JSON.stringify({ schemaVersion: 10, githubHost: site }));
  commit();
  const folder = join(repository, 'checkout');
  mkdirSync(folder);
  const event = teamEvent(
    {
      GITHUB_REPOSITORY: NAME,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: 'event',
      GITHUB_SHA: 'b'.repeat(40),
    },
    () =>
      JSON.stringify({ pull_request: { base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } } }),
  );
  let calls = 0;
  assert.throws(
    () =>
      fetchTeam({ ...repo, repository: folder }, event, 'https://' + site, 'fixture', () => {
        calls++;
        return '';
      }),
    { reason: 'team_check_host' },
  );
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(folder), []);
  typedIn(t, repository);
  const before = snapshot();
  for (const args of [[], ['--repository', repository]]) {
    assert.equal(
      await run(['init', ...args, '--team', '--owner', '@acme/backend'], {
        ...host,
        github: () => assert.fail('unexpected request'),
      }),
      EXIT.refused,
    );
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'team_check_host');
    assert.deepEqual(snapshot(), before);
  }
});

test(
  'Enterprise order reads precede each planner call and the gate reads independently',
  compiledToyOptions(),
  async (t) => {
    const w = await qaWorld(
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
      undefined,
      site,
    );
    const phase = () =>
      w.requests.splice(0).map((args) => {
        assert.equal(args[args.indexOf('--hostname') + 1], site);
        return args[1] === 'graphql'
          ? args.some((x) => x.includes('nameWithOwner') && !x.includes('pullRequest('))
            ? 'default'
            : 'pull'
          : args[3]?.includes('pulls?')
            ? 'open'
            : 'order';
      });
    const title = w.order.title;
    w.order.title = ' ';
    const refusal = await w.invoke('qa');
    assert.equal(refusal.line.refusal, 'qa_order_unreadable');
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(await w.records(), []);
    const sequence = ['default', 'open', 'order'];
    assert.deepEqual(phase(), sequence);
    w.order.title = title;
    await w.finish();
    assert.deepEqual(phase(), sequence);
    const calls = w.stub.calls().filter((c) => c.args.includes('--system-prompt'));
    assert.equal(calls.length, 1);
    for (const mark of [title, w.order.body]) assert.ok(calls[0]!.input.includes(mark));
    assert.deepEqual(
      (await w.records()).map((x) => x.state),
      ['finished'],
    );
    await w.judge();
    assert.deepEqual(phase(), ['default', 'pull', 'order']);
  },
);

test('delivery checks the bound branch, updates the exact pair and confirms on the same host', async (t) => {
  const { target, world, hostFor, row, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    site,
  );
  accountHome(t, world.host.home);
  const source = hostFor([row]),
    runner = source.github!(target.gh);
  let collected: readonly string[] = [];
  let confirmed = false;
  const trace: string[] = [];
  const host: Host = {
    ...source,
    environment: { ...source.environment, GH_HOST: 'other.example.org' },
    background: (argv) => {
      collected = argv;
    },
    github: () => ({
      async run(args, input, limit) {
        assert.equal(args[args.indexOf('--hostname') + 1], site);
        const q = args.find((x) => x.startsWith('query=')) ?? '';
        trace.push(
          args[1] !== 'graphql'
            ? 'open'
            : q.includes('mutation')
              ? 'advance'
              : q.includes('pullRequest(')
                ? 'pull'
                : q.includes('nameWithOwner')
                  ? 'default'
                  : 'confirm',
        );
        const answer = await runner.run(args, input, limit);
        if (trace.at(-2) === 'advance') {
          const result = JSON.parse(Buffer.from(answer.stdout).toString('utf8')).data.repository;
          assert.equal(result.defaultBranchRef.target.oid, row.head);
          assert.equal(result.pullRequest.number, row.number);
          assert.equal(result.pullRequest.state, 'MERGED');
          assert.equal(result.pullRequest.mergeCommit.oid, row.head);
          confirmed = true;
        }
        return answer;
      },
    }),
  };
  const { base, head } = row;
  assert.equal(await deliverProject(host, target), EXIT.passed, world.world.lines.at(-1));
  const answer = world.last();
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.pullRequest, row.number);
  assert.deepEqual([answer.base, answer.head], [base, head]);
  assert.ok(confirmed);
  assert.deepEqual(
    service.advances().map((x) => [x.variables.ref, x.variables.base, x.variables.head]),
    [['refs/heads/develop', base, head]],
  );
  assert.equal(collected[collected.indexOf('--main') + 1], 'refs/remotes/origin/develop');
  assert.deepEqual(trace, ['default', 'open', 'pull', 'pull', 'pull', 'advance', 'pull']);
});

test('a main request against develop, a missing tip and an already merged branch stop before writing', async (t) => {
  const { world, target, hostFor, row, remote, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    site,
  );
  const host = hostFor([row]);
  row.ref = 'main';
  await assert.rejects(checkoutPull(host, target, 'deliver'), { code: 'pull_refused' });
  await assert.rejects(
    deliverProject({ ...host, execution: () => assert.fail('unexpected project start') }, target),
    { code: 'pull_refused', message: /targets main, not the default branch develop/u },
  );
  const args = world.gateArgs();
  args[args.indexOf('--repository') + 1] = world.work;
  for (const name of ['--checkout', '--green', '--contract']) {
    const index = args.indexOf(name);
    assert.ok(index >= 0);
    args.splice(index, 2);
  }
  const exit = await world.run([...args, '--vcs', 'github', '--gh', target.gh], host);
  assert.equal(exit, EXIT.jobBlocked, JSON.stringify(world.last()));
  assert.equal(world.last().merge.refused, 'wrong_target');
  row.ref = 'develop';
  remote.tip = 'd'.repeat(40);
  await assert.rejects(checkoutPull(host, target, 'qa'), { code: 'github_host_unavailable' });
  remote.tip = row.base;
  const source = hostFor(
    [],
    [{ ...row, state: 'closed', merged: '2025-01-01T00:00:00Z', commit: row.head }],
  );
  const runner = source.github!(target.gh);
  const states: string[] = [];
  await assert.rejects(
    checkoutPull(
      {
        ...source,
        github: () => ({
          run(args, input, limit) {
            if (args[3]?.includes('pulls?'))
              states.push(args[3].split('state=')[1]!.split('&')[0]!);
            return runner.run(args, input, limit);
          },
        }),
      },
      target,
      'deliver',
    ),
    { code: 'pull_refused' },
  );
  assert.deepEqual(states, ['open', 'closed']);
  assert.equal(service.advances().length, 0);
});

test('a signed-in writer on develop can fast-forward and sign-out stops before GraphQL', async (t) => {
  const { host } = makeHost(t);
  for (const signed of [false, true]) {
    const calls: string[] = [];
    const [check] = await platformChecks(
      {
        ...host,
        github: () => ({
          async run(args) {
            assert.equal(args[args.indexOf('--hostname') + 1], site);
            if (args.includes('/user')) {
              calls.push('user');
              return { exit: signed ? 0 : 1, stdout: Buffer.alloc(0) };
            }
            assert.equal(args[1], 'graphql');
            calls.push('settings');
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  data: {
                    repository: {
                      viewerPermission: 'WRITE',
                      mergeQueue: null,
                      squashMergeAllowed: true,
                      mergeCommitAllowed: true,
                      rebaseMergeAllowed: true,
                      defaultBranchRef: {
                        name: 'develop',
                        target: { oid: 'a'.repeat(40) },
                        ...branchRules(),
                      },
                    },
                  },
                }),
              ),
            };
          },
        }),
      },
      { gh: gitPath(), repository: NAME },
      [resolveConfig({ project: JSON.stringify({ schemaVersion: 10, githubHost: site }) })],
      null,
      site,
    );
    assert.deepEqual(calls, signed ? ['user', 'settings'] : ['user']);
    if (signed) {
      assert.equal(check?.status, 'passed');
      assert.equal(check.detail.path, 'fast-forward');
      assert.equal(check.detail.target, 'develop');
      assert.equal(check.detail.actionsApp, 'unknown');
    } else assert.equal(check?.reason, 'gh_sign_in_required');
  }
});

test('the Enterprise queue reads both rulesets and distinguishes an absent app from an unknown one', async () => {
  for (const unbound of [false, true]) {
    const answers = configured();
    if (unbound) {
      const check = statusChecksRule();
      check.parameters.required_status_checks = [{ context: 'ci-gate' }];
      answers.set(
        PATHS.rules,
        ok(
          rulesAnswer(
            undefined,
            repositoryRules().map((rule) =>
              rule.type === 'required_status_checks' ? check : rule,
            ),
          ),
        ),
      );
    }
    const recorded = new Map(
      [...answers].map(([path, reply]) => [
        path.replace('/main?', '/develop?'),
        { ...reply, text: reply.text.replaceAll('main', 'develop') },
      ]),
    );
    const gh = fakeGh(recorded, site);
    const result = await readQueueSettings({
      host: site,
      repository: 'temrax/temrax',
      runner: gh.runner,
    });
    assert.deepEqual(
      gh.calls.map((args) => args.at(-1)).sort(),
      [
        PATHS.repository,
        PATHS.rules.replace('/main?', '/develop?'),
        PATHS.ruleset(ORG_RULESET),
        PATHS.ruleset(REPO_RULESET),
      ].sort(),
    );
    assert.equal(result.actionsApp, 'unknown');
    assert.deepEqual(result.checks, [{ context: 'ci-gate', app: unbound ? null : 15368 }]);
    assert.deepEqual(
      result.problems,
      unbound ? [{ code: 'check_unbound', context: 'ci-gate' }] : [],
    );
    assert.deepEqual(result.notes, []);
  }
});

test('the offline detail page shows a pull anchor only with repository and number', () => {
  const source = readFileSync(new URL('../src/ui/page/detail.js', import.meta.url), 'utf8');
  for (const [github, pullRequest] of [
    ['orchard/press', 7],
    [null, 7],
    ['orchard/press', null],
  ] as const) {
    const link = runInNewContext(source + "\nlinksOf({pullRequest},{id:'cost'}).children[1]", {
      COST: null,
      DATA: { project: { github, githubHost: site } },
      pullRequest,
      h: (tag: string, attr: unknown, ...children: unknown[]) => ({ tag, attr, children }),
    });
    if (!github || !pullRequest) assert.equal(link, null);
    else {
      assert.equal(link.tag, 'a');
      assert.equal(link.attr.href, 'https://' + site + '/orchard/press/pull/7');
    }
  }
});

const repository = 'toy-owner/toy-repo';
const options = ['--github-repository', repository];
const adapter = 'github-pull';

function observation(t: TestContext, schemaVersion = 2, githubHost?: string) {
  const world = makeWorld(t);
  const {
    repository: root,
    store,
    runs,
    merged,
  } = observed(world, {
    schemaVersion,
    ...(githubHost ? { githubHost } : {}),
    observation: { predicate: 'merged-router-approval' },
  });
  if (githubHost)
    historyGit(
      root,
      null,
      'remote',
      'add',
      'origin',
      'git@' + githubHost + ':' + repository + '.git',
    );
  const commit = historyGit(root, null, 'rev-parse', MAIN);
  const answers = JSON.parse(
    readFileSync(
      new URL('../../ci-github-actions/test/fixtures/pull-facts.json', import.meta.url),
      'utf8',
    ).replaceAll('b'.repeat(40), commit),
  );
  const vcs = mergedPull(
    answers.timeline.data.repository.pullRequest.headRefOid,
    historyGit(root, null, 'rev-parse', MAIN + '^'),
  );
  /** The one job of a run, when the test gives its end. */
  const jobs = (path: string) => {
    const run = /runs\/(\d+)\/attempts\/\d+\/jobs/u.exec(path)?.[1];
    const end = run && answers.jobs?.[run];
    return end
      ? {
          total_count: 1,
          jobs: [{ run_id: Number(run), conclusion: 'success', completed_at: end }],
        }
      : undefined;
  };
  const calls: { args: readonly string[]; input: Uint8Array | null }[] = [];
  const runner: GhRunner = {
    async run(args, input) {
      calls.push({ args, input });
      const response =
        args[1] === 'graphql'
          ? args.some((arg) => arg.includes('baseRefName'))
            ? vcs
            : answers.timeline
          : (jobs(args.at(-1)!) ??
            (args.at(-1)!.includes('event=pull_request') ? answers.ci : answers.group));
      if (response === null) return { exit: 1, stdout: new Uint8Array() };
      if (response instanceof Error) throw response;
      return { exit: 0, stdout: new TextEncoder().encode(JSON.stringify(response)) };
    },
  };
  async function observe(extra = options, environment = {}, main = MAIN, mismatch = false) {
    const exit = await run(
      [
        'observe',
        '--repository',
        root,
        '--root',
        store,
        '--main',
        main,
        '--delivery-pattern',
        PATTERN,
        '--router-results',
        runs,
        ...extra,
      ],
      {
        ...world.host,
        environment: { ...world.host.environment, ...environment },
        github: () => runner,
      },
    );
    const line = JSON.parse(world.lines.at(-1)!);
    if (mismatch) {
      assert.equal(line.refusal, 'github_host_mismatch', JSON.stringify(line));
      throw new Error('host refused');
    }
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.equal(line.collect, 'collected');
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const delivery = report.deliveries.find((item) => item.delivery === 'TOY.1')!;
    const gaps = report.gaps.filter((gap) => gap.adapter === adapter);
    return { line, report, delivery, gaps };
  }
  return { world, root, store, commit, calls, answers, vcs, observe, merged };
}

test('observation uses only the pinned origin and renders offline', async (t) => {
  for (const prefix of ['https://', 'ssh://git@', 'git@']) {
    const { world, root, calls, observe, commit } = observation(t, 10, site);
    const address = (hostname: string) =>
      prefix + hostname + (prefix === 'git@' ? ':' : '/') + repository + '.git';
    for (const bad of ['other.example.org', site + '.example.org']) {
      historyGit(root, null, 'remote', 'set-url', 'origin', address(bad));
      await assert.rejects(observe(options, {}, MAIN, true), /host refused/u);
      assert.equal(calls.length, 0);
    }
    historyGit(root, null, 'remote', 'set-url', 'origin', address(site));
    historyGit(root, null, 'config', '--add', 'remote.origin.url', address(site));
    await assert.rejects(observe(options, {}, MAIN, true), /host refused/u);
    assert.equal(calls.length, 0);
    historyGit(root, null, 'config', '--replace-all', 'remote.origin.url', address(site));
    const { delivery, gaps } = await observe();
    assert.deepEqual(gaps, []);
    assert.equal(delivery.process.readyToMergeSeconds, 1440);
    const got = calls.map(({ args }) => {
      assert.equal(args[args.indexOf('--hostname') + 1], site);
      return args[1] === 'graphql'
        ? args.some((arg) => arg.includes('baseRefName'))
          ? 'pull'
          : 'timeline'
        : args.at(-1)!;
    });
    const runs = 'repos/' + repository + '/actions/runs';
    const groups = runs + '?event=merge_group&head_sha=' + commit + '&per_page=100';
    assert.deepEqual(got, [
      'timeline',
      'pull',
      runs + '?event=pull_request&head_sha=' + 'a'.repeat(40) + '&per_page=100',
      runs + '/47000000001/attempts/2/jobs?per_page=100',
      groups,
      runs + '/47000000002/attempts/1/jobs?per_page=100',
      groups,
    ]);
    assert.equal(
      await run(['ui', '--repository', root, '--main', MAIN, '--no-open'], {
        ...world.host,
        github: () => assert.fail('online page'),
      }),
      EXIT.passed,
    );
    assert.equal((await observe()).line.appended, 0);
  }
});

test('observe --fetch uses the pinned origin and drops the ambient host for Git', async (t) => {
  const host = 'source.example.org';
  const { observe, root, commit } = observation(t, 10, host);
  const main = 'refs/remotes/origin/develop';
  historyGit(root, null, 'update-ref', main, commit);
  const previous = process.env.GH_HOST;
  const spawn = childProcess.spawn;
  const fetches: { destination: string | undefined; override: boolean }[] = [];
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previous;
  });
  process.env.GH_HOST = 'other.example.org';
  childProcess.spawn = new Proxy(spawn, {
    apply(fn, self, args) {
      const argv = args[1] as string[];
      if (!Array.isArray(argv) || !argv.includes('fetch')) return Reflect.apply(fn, self, args);
      assert.ok(
        argv.some((arg) => arg.includes('develop')),
        JSON.stringify(argv),
      );
      fetches.push({
        destination: argv
          .find((arg) => arg.startsWith('remote.') && arg.includes('.url='))
          ?.split('=')[1],
        override: 'GH_HOST' in args[2].env,
      });
      // Exercise the real collection path up to the fetch without network access.
      return spawn(process.execPath, ['--version'], { stdio: 'ignore' });
    },
  });
  syncBuiltinESMExports();
  await observe([...options, '--fetch'], {}, main);
  assert.deepEqual(fetches, [
    { destination: 'https://' + host + '/' + repository + '.git', override: false },
  ]);
});

test('the default pin controls a downstream gate read even with a different candidate host', async (t) => {
  const { world, target, hostFor, row, service } = await setup(
    t,
    'pass',
    'develop',
    undefined,
    site,
  );
  const file = join(world.work, 'temrax.config.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const other = 'other.example.org';
  writeFileSync(file, JSON.stringify({ ...data, githubHost: other }));
  git(world.work, ['add', 'temrax.config.json']);
  git(world.work, ['commit', '-qm', 'Propose another host']);
  row.head = git(world.work, ['rev-parse', 'HEAD']);
  const source = hostFor([row]);
  const runner = source.github!(target.gh);
  const trace: string[] = [];
  const host: Host = {
    ...source,
    github: () => ({
      run(args, input, limit) {
        assert.equal(args[args.indexOf('--hostname') + 1], site);
        trace.push(
          args.some((s) => s.includes('nameWithOwner') && !s.includes('pullRequest('))
            ? 'default'
            : 'pull',
        );
        return runner.run(args, input, limit);
      },
    }),
  };
  const read = () =>
    readPull(host, { vcs: 'github', gh: target.gh }, target.repo, NAME, row.number);
  assert.equal((await read()).pull.head, row.head);
  assert.deepEqual(trace.splice(0), ['default', 'pull']);
  git(world.work, ['remote', 'set-url', 'origin', 'https://' + other + '/' + NAME]);
  await assert.rejects(read(), { code: 'github_host_mismatch' });
  assert.deepEqual(trace, []);
  assert.deepEqual(service.advances(), []);
});

test('public setup needs no hostname and invalid project host fields stop before the first request', async (t) => {
  const { host, repository, config, commit, repo } = localProject(t, 'github.com');
  const exit = await run(['init', '--repository', repository], {
    ...host,
    github: () => assert.fail('unexpected request'),
  });
  assert.equal(exit, EXIT.passed);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).githubHost, undefined);
  for (const [schemaVersion, githubHost] of [
    [9, site],
    [10, [site]],
    [10, ''],
    [10, 'https://' + site],
    [10, site + '/project'],
  ] as const) {
    writeFileSync(config, JSON.stringify({ schemaVersion, githubHost }));
    const tip = commit();
    await assert.rejects(githubSite(repo), { code: 'github_host_unavailable' });
    await assert.rejects(githubSite(repo, {}), { code: 'init_conflict' });
    await assert.rejects(checkTipHost(repo, tip, 'github.com'), { code: 'base_changed' });
  }
});
