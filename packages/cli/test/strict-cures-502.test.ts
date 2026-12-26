// Strict-reading regression tests for #502 Findings 6, 8, 9, 10, 11, and 12.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { mergeCommit } from '@temrax/vcs-github';
import { baseChangeImpact, localEvidenceStore, recheck } from '@temrax/verify';
import { defaultBranchAnswer, landingAnswer } from '../../vcs-github/test/support/world.ts';
import {
  configured,
  fakeGh,
  ok as okRest,
  PATHS,
  repositoryAnswer,
  rulesAnswer,
} from '../../vcs-github/test/support/settings-answers.ts';
import { ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { rememberDefaultBranch } from '../src/collection.ts';
import { cures } from '../src/cures.ts';
import { checkDefaultBranch, checkoutPull, deliverProject, project } from '../src/deliver.ts';
import { platformChecks, VCS_SETTINGS_CHECK } from '../src/doctor-vcs.ts';
import { decisionSummary, staleBaseHint } from '../src/gate.ts';
import type { Host } from '../src/host.ts';
import { baseBranchMessage } from '../src/init-advice.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { redEnvironmentHint } from '../src/red-steps.ts';
import { journalFolder } from '../src/verify-marker.ts';
import { checkedBase, installedAdapter, stepEnvironment } from '../src/verify-plan.ts';
import { git, NAME } from './support/gate-world.ts';
import { setup } from './support/delivery.ts';
import { commitAll } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const runGh = (args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile('gh', [...args], { encoding: 'utf8', env }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });

test('Finding 9: redEnvironmentHint covers cures.redCommand on ECONNREFUSED and stays null on plain compile errors', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-finding9-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const envLog = join(dir, 'conn.log');
  writeFileSync(envLog, 'Error: connect ECONNREFUSED 127.0.0.1:5432\n');
  const plainLog = join(dir, 'syntax.log');
  writeFileSync(plainLog, 'SyntaxError: Unexpected token }\n');

  const failing = (output: string) => ({
    name: 'integration',
    outcome: 'failed' as const,
    exit: 1,
    failed: [] as readonly string[],
    flaky: [] as readonly string[],
    problems: [] as readonly string[],
    stillRunning: [] as readonly { readonly name: string; readonly pid: number }[],
    output,
  });

  assert.equal(
    redEnvironmentHint(cures.redCommand, [], [failing(envLog)]),
    cures.redTestOfCommandEnvironment,
  );
  assert.equal(redEnvironmentHint(cures.redCommand, [], [failing(plainLog)]), null);
});

test('Finding 10: gate decision with verify_stale caused by adapter_refused never advises merging the default branch', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'counted', true);
  // Move base on an unrelated file, verify against the original base, then run gate through the
  // queue/merge-commit path with the adapter refusing `affected` during recheck -> adapter_refused.
  row.base = world.commitOn(row.base, { 'docs/other.md': 'unrelated\n' }, 'Unrelated move');
  git(world.work, ['checkout', '--quiet', row.branch]);

  assert.equal(
    await run(
      ['verify', 'run', '--repository', world.work, '--base', world.base, '--git', gitPath()],
      hostFor([row]),
    ),
    EXIT.passed,
    world.world.lines.at(-1),
  );
  const green = world.last().green as string;
  assert.ok(typeof green === 'string' && green.length === 64);

  const baseHost = hostFor([row]);
  const refusingHost: Host = {
    ...baseHost,
    execution: (slot) => {
      const inner = baseHost.execution(slot);
      return async (request) => {
        if (slot.endsWith('adapter')) {
          const parsed = JSON.parse(request.input);
          if (parsed.operation === 'affected') {
            return {
              ...(await inner(request)),
              stdout: JSON.stringify({
                outcome: 'refused',
                reason: { code: 'tool_broken', message: 'adapter refused' },
              }),
            };
          }
        }
        return inner(request);
      };
    },
  };
  const exit = await run(
    [
      'gate',
      '--repository',
      world.work,
      '--repository-name',
      NAME,
      '--pull-request',
      '7',
      '--vcs',
      'github',
      '--gh',
      target.gh,
      '--git',
      target.repo.git,
      '--green',
      green,
    ],
    refusingHost,
  );
  assert.equal(exit, EXIT.domainBlocked, world.world.lines.at(-1));
  const last = world.last();
  assert.equal(last.outcome, 'blocked');
  assert.ok(
    last.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
    JSON.stringify(last.decision.reasons),
  );
  assert.equal(
    last.decision.message,
    undefined,
    `adapter_refused must not advise merging default branch: ${JSON.stringify(last.decision)}`,
  );
});

test('Finding 11: checkDefaultBranch and baseBranchMessage name the real default branch and distinguish stale tip vs wrong branch', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'develop']);
  commitAll(folder, { 'package.json': '{"name":"toy","scripts":{"test":"node --test"}}\n' });
  git(folder, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);
  const localHead = git(folder, ['rev-parse', 'HEAD']);
  const remoteTip = 'd'.repeat(40);
  const ghHost: Host = {
    ...host,
    github: () => ({
      run: async () => ({
        exit: 0,
        stdout: Buffer.from(defaultBranchAnswer('develop', remoteTip)),
      }),
    }),
  };
  const target = await project(ghHost, folder, gitPath());
  assert.equal(target.branch, 'develop');
  assert.notEqual(localHead, remoteTip);

  // Stale tip on the real default branch `develop`: must advise fetch/pull on develop, NEVER switch to main.
  await assert.rejects(checkDefaultBranch(ghHost, target), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'base_changed');
    assert.match(error.message, /Branch "develop" does not match the current develop branch/u);
    assert.match(error.message, /git fetch origin/u);
    assert.doesNotMatch(error.message, /git switch main|"main"/u);
    return true;
  });

  // Wrong branch (`feature`) when default branch is `develop`: must advise `git switch develop`, NEVER `main`.
  git(folder, ['checkout', '--quiet', '-b', 'feature']);
  const featureTarget = await project(ghHost, folder, gitPath());
  await assert.rejects(checkDefaultBranch(ghHost, featureTarget), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'base_changed');
    assert.match(
      error.message,
      /You are on branch "feature", not the default branch "develop"\. Run "git switch develop"/u,
    );
    assert.doesNotMatch(error.message, /git switch main|"main"/u);
    return true;
  });

  // Direct helper still keeps exact default `"main"` wording when default branch is main.
  assert.match(baseBranchMessage('feature'), /not the default branch "main".*git switch main/u);
  assert.match(baseBranchMessage('main'), /Branch "main" does not match the current main branch/u);
  void lines;
});

test('Finding 12: doctor reports HTTP 407 proxy auth without advising gh auth login, while 401 still advises gh auth login', async (t) => {
  const { root, host, lines } = makeHost(t);
  const config = resolveConfig({});
  // Exercise the real ghCommand classifier path with HTTP 407 on stderr/stdout.
  const proxyHost: Host = {
    ...host,
    github: () => ({
      run: async () => ({
        exit: 1,
        stdout: Buffer.from(''),
        failure: 'proxy_auth' as const,
      }),
    }),
  };

  const proxyChecks = await platformChecks(proxyHost, { repository: NAME, gh: 'gh' }, [config]);
  assert.equal(proxyChecks.length, 1);
  assert.equal(proxyChecks[0]!.id, VCS_SETTINGS_CHECK);
  assert.equal(proxyChecks[0]!.reason, 'proxy_auth_required');
  assert.doesNotMatch(JSON.stringify(proxyChecks[0]!.detail), /gh auth login/iu);

  // Full doctor run surfaces proxy guidance in operatorSteps without advising `gh auth login`.
  const ghStub = join(root, 'gh-407.mjs');
  writeFileSync(
    ghStub,
    "process.stderr.write('Proxy Authentication Required (HTTP 407)\\n'); process.exit(1);\n",
  );
  const doctorExit = await run(
    ['doctor', '--vcs', 'github', '--repository-name', NAME, '--gh', ghStub],
    proxyHost,
  );
  assert.equal(doctorExit, EXIT.domainBlocked, lines.at(-1));
  const report = JSON.parse(lines.at(-1)!);
  const vcsCheck = report.checks.find((c: { id: string }) => c.id === VCS_SETTINGS_CHECK);
  assert.equal(vcsCheck.reason, 'proxy_auth_required');
  assert.ok(
    report.operatorSteps.some((step: string) => /HTTP 407.*HTTPS_PROXY/u.test(step)),
    JSON.stringify(report.operatorSteps),
  );
  assert.ok(
    !report.operatorSteps.some((step: string) => /gh auth login/iu.test(step)),
    JSON.stringify(report.operatorSteps),
  );

  // Control: HTTP 401 Unauthorized still yields gh_sign_in_required + gh auth login.
  const authHost: Host = {
    ...host,
    github: () => ({
      run: async () => ({
        exit: 1,
        stdout: Buffer.from('{"status":"401","message":"Bad credentials"}'),
        failure: 'auth' as const,
      }),
    }),
  };
  const authChecks = await platformChecks(authHost, { repository: NAME, gh: 'gh' }, [config]);
  assert.equal(authChecks[0]!.reason, 'gh_sign_in_required');
  assert.equal(authChecks[0]!.detail['action'], 'gh auth login');
});

test('Finding 8: observe falls back to origin/main when a remembered default branch ref was deleted', async (t) => {
  const { root, host, lines } = makeHost(t);
  const remote = join(root, 'remote.git');
  const work = join(root, 'work');
  git(root, ['init', '--quiet', '--bare', '--initial-branch', 'main', remote]);
  git(root, ['clone', '--quiet', remote, work]);
  commitAll(work, {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
    'package.json': '{"name":"toy"}\n',
  });
  git(work, ['push', '--quiet', 'origin', 'main']);

  // Remember a former default branch `refs/remotes/origin/develop` that no longer exists.
  rememberDefaultBranch(host, work, 'refs/remotes/origin/develop');

  const exit = await run(['observe', '--repository', work, '--git', gitPath()], host);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  const out = JSON.parse(lines.at(-1)!);
  assert.equal(out.command, 'observe');
});

test('Finding 6: real gh --jq projection preserves non-array {} instead of turning it into []', async (t) => {
  try {
    await runGh(['--version']);
  } catch {
    t.skip('gh CLI not installed on PATH');
    return;
  }

  const { root, host } = makeHost(t);
  const work = join(root, 'work');
  mkdirSync(work);
  git(work, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(work, { 'a.txt': 'hello\n' });
  git(work, ['checkout', '--quiet', '-b', 'feature/one']);
  commitAll(work, { 'b.txt': 'world\n' });
  const head = git(work, ['rev-parse', 'HEAD']).trim();
  git(work, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);

  // Serve `{}` (or `[]` for control) for closed-PR lookup over local HTTP, piped through REAL `gh api --jq`.
  let closedBody = '{}';
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(req.url?.includes('state=closed') ? closedBody : '[]');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  const ghHost: Host = {
    ...host,
    github: () => ({
      run: async (args) => {
        if (args.includes('graphql')) {
          return { exit: 0, stdout: Buffer.from(defaultBranchAnswer('main', head)) };
        }
        const resource = args.find((a) => a.startsWith('repos/'))!;
        const jqIndex = args.indexOf('--jq');
        const jqFilter = jqIndex >= 0 ? args[jqIndex + 1]! : '.';
        const stdout = await runGh(
          ['api', `http://127.0.0.1:${port}/${resource}`, '--jq', jqFilter],
          { ...process.env, GH_TOKEN: 'dummy-local-test' },
        );
        return { exit: 0, stdout: Buffer.from(stdout) };
      },
    }),
  };

  const target = await project(ghHost, work, gitPath());
  // Because closed lookup returned `{}` (not `[]`), checkoutPull must refuse with `github_unavailable`
  // (could not check closed PRs) instead of silently turning `{}` into `[]` and saying `No open pull request found`.
  await assert.rejects(checkoutPull(ghHost, target, 'deliver'), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'github_unavailable', error.message);
    assert.match(error.message, /could not check/iu);
    assert.doesNotMatch(error.message, /No open pull request found/u);
    return true;
  });
  assert.ok(
    seen.some((url) => url.includes('state=closed')),
    `expected real HTTP closed-PR request, saw: ${JSON.stringify(seen)}`,
  );

  // Control twin: when closed lookup actually returns `[]`, checkoutPull still reports no open pull request.
  closedBody = '[]';
  await assert.rejects(checkoutPull(ghHost, target, 'deliver'), (error: unknown) => {
    assert.equal(error instanceof CliRefusal, true);
    assert.equal((error as CliRefusal).code, 'pull_refused', (error as CliRefusal).message);
    assert.match((error as CliRefusal).message, /No open pull request found/u);
    return true;
  });
});

test('Round 2 Finding 2: large (~11 MB) Go test JSON output extracts failure text without RangeError stack overflow', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-r2-finding2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Build ~140,000 Go JSON Output events (> V8 spread argument limit, ~11 MB) for one failing test
  // plus a passing control twin of the same size that contains ECONNREFUSED.
  const line = '{"Action":"output","Package":"example/pkg","Test":"TestBig","Output":"step\\n"}\n';
  const count = 140_000;
  const body = line.repeat(count);
  const envEvent =
    '{"Action":"output","Package":"example/pkg","Test":"TestBig","Output":"dial tcp 127.0.0.1:5432: connect: ECONNREFUSED\\n"}\n';
  const failReport = join(dir, 'go-fail.json');
  writeFileSync(
    failReport,
    '{"Action":"run","Package":"example/pkg","Test":"TestBig"}\n' +
      body +
      envEvent +
      '{"Action":"fail","Package":"example/pkg","Test":"TestBig"}\n',
  );
  const passReport = join(dir, 'go-pass.json');
  writeFileSync(
    passReport,
    '{"Action":"run","Package":"example/pkg","Test":"TestBig"}\n' +
      body +
      envEvent +
      '{"Action":"pass","Package":"example/pkg","Test":"TestBig"}\n',
  );

  const failing = (output: string) => ({
    name: 'go',
    outcome: 'failed' as const,
    exit: 1,
    failed: ['example/pkg/TestBig'] as readonly string[],
    flaky: [] as readonly string[],
    problems: [] as readonly string[],
    stillRunning: [] as readonly { readonly name: string; readonly pid: number }[],
    output,
  });

  assert.equal(
    redEnvironmentHint(cures.redTestOfCommand, [], [failing(failReport)]),
    cures.redTestOfCommandEnvironment,
  );
  // Passing test of the same large size must still return null (never leak passing output).
  assert.equal(redEnvironmentHint(cures.redTestOfCommand, [], [failing(passReport)]), null);

  // QA plan row F5: ~11 MB JUnit XML failure segments (>130,000 text parts) must also extract
  // iteratively without hitting call-stack spread limits, while a passing XML twin stays null.
  const xmlChunk = '<system-err>step line of diagnostic output for xml stack check</system-err>\n';
  const xmlBody = xmlChunk.repeat(140_000);
  const xmlFailReport = join(dir, 'junit-fail.xml');
  writeFileSync(
    xmlFailReport,
    '<testsuite name="big" tests="1" failures="1"><testcase name="TestBig">' +
      '<failure message="failed">dial tcp 127.0.0.1:5432: connect: ECONNREFUSED</failure>\n' +
      xmlBody +
      '</testcase></testsuite>\n',
  );
  const xmlPassReport = join(dir, 'junit-pass.xml');
  writeFileSync(
    xmlPassReport,
    '<testsuite name="big" tests="1" failures="0"><testcase name="TestBig">' +
      '<system-err>dial tcp 127.0.0.1:5432: connect: ECONNREFUSED</system-err>\n' +
      xmlBody +
      '</testcase></testsuite>\n',
  );
  assert.equal(
    redEnvironmentHint(cures.redTestOfCommand, [], [failing(xmlFailReport)]),
    cures.redTestOfCommandEnvironment,
  );
  assert.equal(redEnvironmentHint(cures.redTestOfCommand, [], [failing(xmlPassReport)]), null);
});

test('Round 2 Finding 3: doctor refuses mixed default branches between readPersonalTarget and readQueueSettings', async () => {
  const single = resolveConfig({ project: '{"schemaVersion":7}' });
  const gh = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';

  const makeDoctorHost = (personalBranch: string, restBranch: string): Host => {
    const answers = configured();
    answers.set(PATHS.repository, okRest({ ...repositoryAnswer(), default_branch: restBranch }));
    answers.set(
      `/repos/temrax/temrax/rules/branches/${encodeURIComponent(restBranch)}?per_page=100`,
      okRest(rulesAnswer([])),
    );
    const rest = fakeGh(answers);
    return {
      platform: process.platform,
      github: () => ({
        async run(...args: Parameters<typeof rest.runner.run>) {
          if (args[0].includes('/user')) return { exit: 0, stdout: new Uint8Array() };
          if (args[0][1] === 'graphql') {
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  data: {
                    repository: {
                      viewerPermission: 'ADMIN',
                      mergeQueue: { id: 'MQ_example' },
                      defaultBranchRef: {
                        name: personalBranch,
                        target: { oid: 'a'.repeat(40) },
                        branchProtectionRule: null,
                        refUpdateRule: null,
                        rules: { totalCount: 1 },
                      },
                    },
                  },
                }),
              ),
            };
          }
          return rest.runner.run(...args);
        },
      }),
    } as unknown as Host;
  };

  // Mixed branches: personal target says `release/2`, queue settings read says `main` -> must block.
  const [mixed] = await platformChecks(
    makeDoctorHost('release/2', 'main'),
    { gh, repository: 'temrax/temrax' },
    [single],
  );
  assert.equal(mixed?.id, VCS_SETTINGS_CHECK);
  assert.equal(mixed?.status, 'blocked', JSON.stringify(mixed));
  assert.equal(mixed?.reason, 'wrong_target', JSON.stringify(mixed));
  assert.equal(mixed?.detail.path, 'blocked');
  assert.equal(mixed?.detail.expectedTarget, 'release/2');
  assert.equal(mixed?.detail.target, 'main');

  // Matching non-main branch control: both reads agree on `release/2` -> passes with queue path.
  const [matched] = await platformChecks(
    makeDoctorHost('release/2', 'release/2'),
    { gh, repository: 'temrax/temrax' },
    [single],
  );
  assert.equal(matched?.id, VCS_SETTINGS_CHECK);
  assert.equal(matched?.status, 'passed', JSON.stringify(matched));
  assert.equal(matched?.reason, null);
  assert.equal(matched?.detail.path, 'queue');
  assert.equal(matched?.detail.target, 'release/2');
});

test('Round 2 Finding 13: protected non-main default branch advice names that branch instead of main', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'pass', 'develop');
  const open = '"branchProtectionRule":null';
  const closed = '"branchProtectionRule":{"id":"rule"}';

  const github = (first: string, landing: string): Host => {
    const host = hostFor([row]);
    const runner = host.github!(target.gh);
    const branchRef = landingAnswer(row.base, row.head, false, 'develop').data.repository
      .defaultBranchRef;
    const look = JSON.stringify({
      data: {
        repository: {
          viewerPermission: 'ADMIN',
          mergeQueue: null,
          defaultBranchRef: branchRef,
        },
      },
    });
    return {
      ...host,
      github: () => ({
        async run(...call) {
          if (call[0].some((word) => word.includes('viewerPermission')))
            return { exit: 0, stdout: Buffer.from(look.replace(open, first)) };
          const { exit, stdout } = await runner.run(...call);
          return {
            exit,
            stdout: Buffer.from(Buffer.from(stdout).toString().replace(open, landing)),
          };
        },
      }),
    };
  };

  // Early checkLanding refusal on protected `develop` without a merge queue.
  let earlyMessage = '';
  await assert.rejects(
    deliverProject(
      { ...github(closed, open), execution: () => assert.fail('started tests') },
      target,
    ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      earlyMessage = error.message;
      return error.code === 'queue_required';
    },
  );
  assert.match(earlyMessage, /The develop branch is protected on GitHub/u);
  assert.match(earlyMessage, /Temrax moves develop itself/u);
  assert.doesNotMatch(earlyMessage, /\bmain\b/u);

  // Late gate refusal (protected only while tests ran) also names `develop` in `hint`.
  assert.equal(await deliverProject(github(open, closed), target), EXIT.jobBlocked);
  const late = world.last();
  assert.equal(late.merge.refused, 'queue_required');
  assert.match(String(late.hint), /The develop branch is protected on GitHub/u);
  assert.match(String(late.hint), /Temrax moves develop itself/u);
  assert.doesNotMatch(String(late.hint), /\bmain\b/u);

  // Standalone `temrax gate --vcs github` on protected `develop` also names `develop` in `hint`.
  const green = late.green as string;
  assert.ok(typeof green === 'string' && green.length === 64);
  const standalone = await run(
    [
      'gate',
      '--vcs',
      'github',
      '--repository',
      world.work,
      '--repository-name',
      NAME,
      '--pull-request',
      String(row.number),
      '--gh',
      target.gh,
      '--git',
      gitPath(),
      '--green',
      green,
    ],
    github(open, closed),
  );
  assert.equal(standalone, EXIT.jobBlocked);
  const gateOut = world.last();
  assert.equal(gateOut.merge.refused, 'queue_required');
  assert.match(String(gateOut.hint), /The develop branch is protected on GitHub/u);
  assert.match(String(gateOut.hint), /Temrax moves develop itself/u);
  assert.doesNotMatch(String(gateOut.hint), /\bmain\b/u);
});

test('QA Row C3: verify_stale sets decision.message only for the five base-move reasons and omits it on adapter_refused and broken receipt', async (t) => {
  // Unit 5+2 table directly on decisionSummary: covers all 5 positive BASE_MOVED_REASONS
  // (including defense-in-depth configuration_changed) and both negative reasons.
  const unitRows: ReadonlyArray<{ readonly reason: string; readonly expectMessage: boolean }> = [
    { reason: 'base_not_ancestor', expectMessage: true },
    { reason: 'moved_own_path', expectMessage: true },
    { reason: 'rule_path_moved', expectMessage: true },
    { reason: 'configuration_changed', expectMessage: true },
    { reason: 'test_impact', expectMessage: true },
    { reason: 'adapter_refused', expectMessage: false },
    { reason: 'receipt_broken', expectMessage: false },
  ];
  for (const row of unitRows) {
    const decided = {
      status: 'decided',
      digest: 'a'.repeat(64),
      repeated: false,
      current: true,
      recheckReason: row.reason,
      judgement: { required: { assignments: [] } },
      decision: {
        decision: 'block',
        effectLevel: 'required',
        reasons: [{ code: 'verify_stale' }],
        disclosures: [],
        required: [],
      },
    } as unknown as Parameters<typeof decisionSummary>[0];
    assert.equal(
      decisionSummary(decided, 'develop').message,
      row.expectMessage ? staleBaseHint('develop') : undefined,
      `unit(develop): ${row.reason}`,
    );
    assert.equal(
      decisionSummary(decided).message,
      row.expectMessage ? staleBaseHint() : undefined,
      `unit(default): ${row.reason}`,
    );
  }

  // End-to-end CLI table via real `temrax gate` AND independent `recheck()` reason assertion so
  // every case proves it actually reaches its distinct recheckReason (not a different stale reason).
  type Case = {
    readonly expectedReason:
      'base_not_ancestor' | 'moved_own_path' | 'rule_path_moved' | 'test_impact' | 'receipt_broken';
    readonly expectMessage: boolean;
    readonly prepare: (
      world: Awaited<ReturnType<typeof setup>>['world'],
      row: Awaited<ReturnType<typeof setup>>['row'],
      green: string,
      home: string,
    ) => void;
  };

  const cases: readonly Case[] = [
    {
      expectedReason: 'base_not_ancestor',
      expectMessage: true,
      prepare: (world, row) => {
        // True sibling of verifyBase (both descend from world.base, neither is ancestor of the other).
        row.base = world.commitOn(
          world.base,
          { 'docs/sibling.md': 'rewritten base\n' },
          'Sibling rewritten base',
        );
      },
    },
    {
      expectedReason: 'moved_own_path',
      expectMessage: true,
      prepare: (world, row) => {
        row.base = world.commitOn(
          row.base,
          { 'src/shared.ts': 'export const a = 9;\n\n\n\nexport const b = 2;\n' },
          'Move top of shared file on base',
        );
      },
    },
    {
      expectedReason: 'rule_path_moved',
      expectMessage: true,
      prepare: (world, row) => {
        row.base = world.commitOn(row.base, { 'AGENTS.md': '# Updated rules\n' }, 'Move rule path');
      },
    },
    {
      expectedReason: 'test_impact',
      expectMessage: true,
      prepare: (world, row) => {
        row.base = world.commitOn(
          row.base,
          { 'src/other.ts': 'export const other = 2;\n' },
          'Move source',
        );
      },
    },
    {
      expectedReason: 'receipt_broken',
      expectMessage: false,
      prepare: (world, row, green, home) => {
        row.base = world.commitOn(row.base, { 'docs/other.md': 'unrelated\n' }, 'Move docs');
        const evidenceRoot = join(placesOf(home).state, 'verify', 'evidence');
        const greenDoc = JSON.parse(
          readFileSync(join(evidenceRoot, green.slice(0, 2), green), 'utf8'),
        );
        const receiptKey = greenDoc.steps[0].record as string;
        rmSync(join(evidenceRoot, receiptKey.slice(0, 2), receiptKey));
      },
    },
  ];

  for (const entry of cases) {
    const { world, target, row, hostFor } = await setup(t, 'counted', true);
    let verifyBase = world.base;
    if (entry.expectedReason === 'base_not_ancestor') {
      // Advance verifyBase by one commit off world.base and branch candidate there so a sibling
      // commit off world.base later is genuinely NOT a descendant of verifyBase.
      verifyBase = world.commitOn(world.base, { 'docs/v1.md': 'v1\n' }, 'Advance verifyBase');
      row.base = verifyBase;
      git(world.work, ['checkout', '--quiet', '-B', row.branch, verifyBase]);
      commitAll(world.work, { 'docs/candidate.md': 'candidate\n' });
      row.head = git(world.work, ['rev-parse', 'HEAD']);
    } else if (entry.expectedReason === 'moved_own_path') {
      // Seed a multi-line file on base, branch candidate editing the bottom line so base moving the
      // top line merges cleanly without conflict while triggering moved_own_path in recheck.
      verifyBase = world.commitOn(
        world.base,
        { 'src/shared.ts': 'export const a = 1;\n\n\n\nexport const b = 2;\n' },
        'Seed shared file',
      );
      row.base = verifyBase;
      git(world.work, ['checkout', '--quiet', '-B', row.branch, verifyBase]);
      commitAll(world.work, {
        'src/shared.ts': 'export const a = 1;\n\n\n\nexport const b = 3;\n',
      });
      row.head = git(world.work, ['rev-parse', 'HEAD']);
    }
    assert.equal(
      await run(
        ['verify', 'run', '--repository', world.work, '--base', verifyBase, '--git', gitPath()],
        hostFor([row]),
      ),
      EXIT.passed,
      entry.expectedReason,
    );
    const green = world.last().green as string;
    assert.ok(typeof green === 'string' && green.length === 64, entry.expectedReason);

    entry.prepare(world, row, green, world.world.home);
    git(world.work, ['checkout', '--quiet', row.branch]);

    // Prove independently that `recheck()` hits the exact expected reason for this fixture.
    const repo = { repository: world.work, git: gitPath() };
    const cfg = await checkedBase(repo, row.base);
    const merged = await mergeCommit(repo, row.base, row.head);
    assert.ok(!('conflict' in merged), entry.expectedReason);
    const checkHost = hostFor([row]);
    const env = stepEnvironment(checkHost.platform, checkHost.environment)!;
    const directRecheck = await ownCheckout(checkHost, world.work, async (owned) => {
      const adapter = installedAdapter(checkHost, repo, cfg, merged.tree, {
        profile: { environment: env },
        places: owned,
      });
      const journal = await journalFolder(repo, cfg.settings.git.approvalRef, owned);
      return await recheck({
        repository: repo,
        store: { ...repo, ref: cfg.settings.git.approvalRef },
        evidence: localEvidenceStore(owned.evidence),
        journal,
        green,
        candidate: merged.commit,
        base: row.base,
        adapter,
      });
    });
    assert.equal(directRecheck.outcome, 'stale', entry.expectedReason);
    assert.equal(directRecheck.reason, entry.expectedReason, entry.expectedReason);

    // Also prove baseChangeImpact hits configuration_changed directly when configuration digest differs.
    if (entry.expectedReason === 'rule_path_moved') {
      const cfgDiff = await baseChangeImpact(
        {
          repository: repo,
          base: row.base,
          adapter: {
            layout: async () => assert.fail('must stop before layout'),
            affected: async () => assert.fail('must stop before affected'),
          } as unknown as Parameters<typeof baseChangeImpact>[0]['adapter'],
        },
        ['docs/non-rule.md'],
        '0'.repeat(64),
      );
      assert.equal(cfgDiff?.outcome, 'stale');
      assert.equal(cfgDiff?.reason, 'configuration_changed');
    }

    const exit = await run(
      [
        'gate',
        '--repository',
        world.work,
        '--repository-name',
        NAME,
        '--pull-request',
        String(row.number),
        '--vcs',
        'github',
        '--gh',
        target.gh,
        '--git',
        target.repo.git,
        '--green',
        green,
      ],
      hostFor([row]),
    );
    assert.equal(exit, EXIT.domainBlocked, entry.expectedReason);
    const out = world.last();
    assert.equal(out.outcome, 'blocked', entry.expectedReason);
    assert.ok(
      out.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
      `${entry.expectedReason}: ${JSON.stringify(out.decision.reasons)}`,
    );
    if (entry.expectMessage) {
      assert.equal(out.decision.message, staleBaseHint(), entry.expectedReason);
    } else {
      assert.equal(out.decision.message, undefined, entry.expectedReason);
    }
  }
});

test('QA Row A10: observe --fetch and ui resolve non-main origin/HEAD when origin/main is absent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-a10-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, 'origin.git');
  const work = join(dir, 'work');
  const storeFetch = join(dir, 'store-fetch');
  const storeUi = join(dir, 'store-ui');
  mkdirSync(bare);
  mkdirSync(work);
  mkdirSync(storeFetch);
  mkdirSync(storeUi);

  git(bare, ['init', '--bare', '--quiet']);
  git(work, ['init', '--quiet', '-b', 'release/2.x']);
  commitAll(work, {
    'temrax.config.json':
      JSON.stringify({ schemaVersion: 2, observation: { namespace: 'rel-watch' } }) + '\n',
  });
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['push', '--quiet', '-u', 'origin', 'release/2.x']);
  git(bare, ['symbolic-ref', 'HEAD', 'refs/heads/release/2.x']);
  git(work, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/2.x']);

  const host = makeHost(t);
  assert.equal(
    await run(['observe', '--repository', work, '--root', storeFetch, '--fetch'], host.host),
    EXIT.passed,
    host.lines.at(-1),
  );
  assert.equal(existsSync(join(storeFetch, '.temrax', 'rel-watch')), true);

  assert.equal(
    await run(['ui', '--repository', work, '--root', storeUi, '--no-open'], host.host),
    EXIT.passed,
    host.lines.at(-1),
  );
  assert.equal(existsSync(join(storeUi, '.temrax', 'rel-watch')), true);
});

test('Round 1 Majors 3 & 4: closed-PR lookup rejects whitespace merged / empty branch or ref, paginates past 10, and fails closed when unexhausted', async (t) => {
  const { world, target, hostFor } = await setup(t);
  const validCommit = 'c'.repeat(40);
  const makeRow = (overrides: Record<string, unknown> = {}) => ({
    number: 11,
    state: 'closed',
    merged: '2026-12-25T12:00:00Z',
    branch: target.branch,
    source: target.name,
    target: target.name,
    head: target.head,
    ref: 'main',
    commit: validCommit,
    ...overrides,
  });

  const withClosedPages = (pages: readonly (readonly unknown[])[]): Host => {
    const baseHost = hostFor([], []);
    return {
      ...baseHost,
      github: (program) => ({
        run: async (args, input, limit) => {
          const url = args.find((arg) => arg.includes('pulls?state=closed'));
          if (url !== undefined) {
            const match = /[?&]page=(\d+)/u.exec(url);
            const page = match ? Number(match[1]) : 1;
            return { exit: 0, stdout: Buffer.from(JSON.stringify(pages[page - 1] ?? [])) };
          }
          return baseHost.github!(program).run(args, input, limit);
        },
      }),
    };
  };

  // Major 3: whitespace merged timestamp, empty branch, or empty ref must refuse github_unavailable.
  for (const [label, badRow] of [
    ['whitespace merged timestamp', makeRow({ merged: '   ' })],
    ['non-ISO merged timestamp', makeRow({ merged: 'yesterday' })],
    ['empty branch', makeRow({ merged: null, commit: null, branch: '' })],
    ['whitespace branch', makeRow({ merged: null, commit: null, branch: '  ' })],
    ['empty ref', makeRow({ merged: null, commit: null, ref: '' })],
  ] as const) {
    await assert.rejects(
      checkoutPull(withClosedPages([[badRow]]), target, 'deliver'),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal, label);
        assert.equal(error.code, 'github_unavailable', label);
        assert.doesNotMatch(error.message, /Nothing left to deliver|Push this branch/u, label);
        return true;
      },
      label,
    );
  }

  // Major 4(a): already-merged PR at position 11 (page 2) is found and reports Nothing left to deliver.
  const filler = (start: number) =>
    Array.from({ length: 10 }, (_, idx) =>
      makeRow({
        number: start + idx,
        merged: null,
        commit: null,
        head: String(start + idx)
          .padStart(40, '0')
          .slice(0, 40),
      }),
    );
  await assert.rejects(
    checkoutPull(withClosedPages([filler(100), [makeRow({ number: 11 })]]), target, 'deliver'),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'pull_refused');
      assert.match(error.message, /Pull request #11 to main is already merged.*Nothing left/u);
      return true;
    },
  );

  // Major 4(b): unexhausted pagination (10 full non-matching pages) fails closed with github_unavailable.
  const fullPages = Array.from({ length: 10 }, (_, pageIdx) => filler(200 + pageIdx * 10));
  await assert.rejects(
    checkoutPull(withClosedPages(fullPages), target, 'deliver'),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'github_unavailable');
      assert.match(error.message, /could not check.*already merged/u);
      assert.doesNotMatch(
        error.message,
        /No open pull request found|Push this branch and open one pull request/u,
      );
      return true;
    },
  );
});

test('Round 1 Major 5: passing Go JSON with non-JSON stderr or retained truncation notice never triggers environmentHint', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-r1-major5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const passingGo = [
    JSON.stringify({ Action: 'run', Package: 'example/pkg', Test: 'TestPass' }),
    JSON.stringify({
      Action: 'output',
      Package: 'example/pkg',
      Test: 'TestPass',
      Output: 'ECONNREFUSED 127.0.0.1:5432 handled cleanly by passing test\n',
    }),
    JSON.stringify({ Action: 'pass', Package: 'example/pkg', Test: 'TestPass' }),
  ].join('\n');

  const failing = (output: string) => ({
    name: 'go',
    outcome: 'failed' as const,
    exit: 1,
    failed: [] as readonly string[],
    flaky: [] as readonly string[],
    problems: [] as readonly string[],
    stillRunning: [] as readonly { readonly name: string; readonly pid: number }[],
    output,
  });

  // 1. Passing Go JSON + non-JSON stderr line -> must stay null (never fall back to raw scan).
  const goWithStderr = join(dir, 'go-stderr.log');
  writeFileSync(goWithStderr, `${passingGo}\ngo: warning: non-json stderr line\n`);
  assert.equal(redEnvironmentHint(cures.redCommand, [], [failing(goWithStderr)]), null);

  // 1b. Passing Go JSON preceded by a compiler diagnostic starting with `<` -> must stay null.
  const goWithAngleDiag = join(dir, 'go-angle-diag.log');
  writeFileSync(goWithAngleDiag, `<command-line>: warning: diagnostics\n${passingGo}\n`);
  assert.equal(redEnvironmentHint(cures.redCommand, [], [failing(goWithAngleDiag)]), null);

  // 2. Passing Go JSON preceded by retained-output truncation notice -> must stay null.
  const goTruncated = join(dir, 'go-trunc.log');
  writeFileSync(goTruncated, `[4096 earlier bytes are left out]\n${passingGo}\n`);
  assert.equal(redEnvironmentHint(cures.redCommand, [], [failing(goTruncated)]), null);

  // 3. Passing JUnit XML preceded by retained-output truncation notice -> must stay null.
  const xmlTruncated = join(dir, 'xml-trunc.log');
  writeFileSync(
    xmlTruncated,
    '[4096 earlier bytes are left out]\n<testsuite><testcase name="ok"><system-out>ECONNREFUSED</system-out></testcase></testsuite>\n',
  );
  assert.equal(redEnvironmentHint(cures.redCommand, [], [failing(xmlTruncated)]), null);

  // 4. Positive control: failing Go test with ECONNREFUSED + non-JSON stderr still raises hint.
  const goFailing = join(dir, 'go-fail.log');
  writeFileSync(
    goFailing,
    [
      'go: warning: leading stderr line',
      passingGo,
      JSON.stringify({ Action: 'run', Package: 'example/pkg', Test: 'TestFail' }),
      JSON.stringify({
        Action: 'output',
        Package: 'example/pkg',
        Test: 'TestFail',
        Output: 'dial tcp 127.0.0.1:5432: connect: ECONNREFUSED\n',
      }),
      JSON.stringify({ Action: 'fail', Package: 'example/pkg', Test: 'TestFail' }),
    ].join('\n') + '\n',
  );
  assert.equal(
    redEnvironmentHint(cures.redCommand, [], [failing(goFailing)]),
    cures.redTestOfCommandEnvironment,
  );
});

test('Round 1 Major 6: gate queue-run surfaces vcs_unavailable with kept-work and retry guidance on GitHub rate limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-r1-major6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = join(dir, 'remote.git');
  const work = join(dir, 'work');
  mkdirSync(bare);
  mkdirSync(work);
  git(bare, ['init', '--bare', '--quiet']);
  git(work, ['init', '--quiet', '-b', 'main']);
  commitAll(work, { 'temrax.config.json': JSON.stringify({ schemaVersion: 7 }) + '\n' });
  const base = git(work, ['rev-parse', 'HEAD']);
  commitAll(work, { 'docs/change.md': 'change\n' });
  const group = git(work, ['rev-parse', 'HEAD']);
  git(work, ['remote', 'add', 'origin', bare]);
  git(work, ['push', '--quiet', 'origin', 'HEAD:refs/heads/main']);

  const retryAfter = '2026-12-25T13:00:00Z';
  const gh = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';
  for (const [label, reply] of [
    [
      'exit-0 GraphQL RATE_LIMITED',
      {
        exit: 0,
        stdout: Buffer.from(
          JSON.stringify({
            errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
          }),
        ),
        failure: 'rate_limit' as const,
        retryAfter,
      },
    ],
    [
      'non-zero HTTP 403 rate limit',
      {
        exit: 1,
        stdout: Buffer.from(JSON.stringify({ message: 'API rate limit exceeded' })),
        failure: 'rate_limit' as const,
        retryAfter,
      },
    ],
  ] as const) {
    const out = join(dir, `out-${label.replaceAll(/\W+/gu, '-')}`);
    const worldHost = makeHost(t);
    const host: Host = {
      ...worldHost.host,
      github: () => ({ run: async () => reply }),
    };
    const exit = await run(
      [
        'gate',
        'queue-run',
        '--remote',
        bare,
        '--repository-name',
        NAME,
        '--base',
        base,
        '--group',
        group,
        '--run',
        '1',
        '--attempt',
        '1',
        '--out',
        out,
        '--gh',
        gh,
        '--git',
        gitPath(),
      ],
      host,
    );
    assert.equal(exit, EXIT.refused, label);
    const line = JSON.parse(worldHost.lines.at(-1)!);
    assert.equal(line.refusal, 'vcs_unavailable', label);
    assert.match(line.message, /rate-limited/iu, label);
    assert.match(line.message, /kept/iu, label);
    assert.match(line.message, /from 13:00 UTC/u, label);
    assert.doesNotMatch(line.message, /gh auth login|sign in/iu, label);
  }
});

test('F8 moved base: start notice is shown once strictly before baseImpactBeforeVerify adapter execution', async (t) => {
  for (const [label, file, expectPass] of [
    ['test-neutral base move lands with one notice before adapter', 'docs/other.md', true],
    ['test-impacting base move stops with one notice before adapter', 'src/other.ts', false],
  ] as const) {
    const { world, target, row, hostFor } = await setup(t, 'counted');
    row.base = world.commitOn(row.base, { [file]: 'moved\n' }, `Move ${file}`);
    git(world.work, ['checkout', '--quiet', row.branch]);

    const events: string[] = [];
    const notices: string[] = [];
    const baseHost = hostFor([row]);
    const host: Host = {
      ...baseHost,
      execution: (slot) => {
        const inner = baseHost.execution(slot);
        return async (request) => {
          events.push(`exec:${slot}`);
          return inner(request);
        };
      },
      terminal: () => ({
        show: (text: string) => {
          assert.equal(
            events.length,
            0,
            `${label}: start notice must precede first execution (${events.join(', ')})`,
          );
          events.push('show');
          notices.push(text);
        },
        ask: async () => assert.fail('deliver never prompts'),
      }),
    };
    if (expectPass) {
      assert.equal(await deliverProject(host, target), EXIT.passed, label);
    } else {
      await assert.rejects(deliverProject(host, target), { code: 'base_changed' }, label);
    }
    assert.deepEqual(notices, [cures.deliveryStartNotice], label);
    assert.equal(events[0], 'show', label);
    assert.ok(
      events.some((entry) => entry.startsWith('exec:')),
      `${label}: expected execution after notice`,
    );
  }
});
