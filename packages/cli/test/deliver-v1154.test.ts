// V1.154 tests: failed closed-PR lookup must not advise opening a second PR, and GitHub rate limits
// across deliver, gate, and doctor report kept work/verification + retry time without blaming sign-in.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ghCommand, type GhRunner } from '@temrax/core';
import { resolveConfig } from '@temrax/core/config';
import {
  ADVANCE_MUTATION,
  DEFAULT_BRANCH_QUERY,
  PERSONAL_QUERY,
  READ_QUERY,
} from '../../vcs-github/src/answers.ts';
import { landingAnswer } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { checkDefaultBranch, checkoutPull } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { platformChecks, VCS_SETTINGS_CHECK } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { greenDigests, setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { makeWorld } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const NOW = Date.parse('2026-12-25T12:22:00Z');
const RESET_1300 = String(Date.parse('2026-12-25T13:00:00Z') / 1000);
const GH = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';

type StubSpec = {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly stderr: string;
  readonly exit: number;
};

function makeStandIn(
  writeFile: (name: string, content: string) => string,
  name: string,
  spec: StubSpec,
): GhRunner {
  const script = writeFile(
    name,
    [
      `const spec = ${JSON.stringify(spec)};`,
      'const args = process.argv.slice(2);',
      'if (args.includes("--include") || args.includes("-i")) {',
      '  process.stdout.write(`HTTP/2 ${spec.status}\\r\\n`);',
      '  for (const [k, v] of Object.entries(spec.headers)) process.stdout.write(`${k}: ${v}\\r\\n`);',
      '  process.stdout.write("\\r\\n");',
      '}',
      'if (!args.includes("--silent") && spec.body !== null) {',
      '  process.stdout.write(typeof spec.body === "string" ? spec.body : JSON.stringify(spec.body));',
      '}',
      'if (spec.stderr) process.stderr.write(spec.stderr);',
      'process.exitCode = spec.exit;',
    ].join('\n'),
  );
  return ghCommand({ program: process.execPath, prefix: [script], now: () => NOW });
}

const RATE_SPECS: Readonly<
  Record<string, { readonly spec: StubSpec; readonly expectTime: RegExp }>
> = {
  primary403: {
    spec: {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': RESET_1300,
        'x-secret-canary': 'CANARY-HEADER',
      },
      body: { message: 'API rate limit exceeded for user.' },
      stderr: 'gh: API rate limit exceeded for user. (HTTP 403) CANARY-STDERR\n',
      exit: 1,
    },
    expectTime: /from 13:00 UTC/u,
  },
  secondaryWithRetryAfter: {
    spec: {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '4950',
        'x-ratelimit-reset': RESET_1300,
        'retry-after': '90',
      },
      body: { message: 'You have exceeded a secondary rate limit.' },
      stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)\n',
      exit: 1,
    },
    expectTime: /from 12:24 UTC/u,
  },
  secondaryNoRetryAfter: {
    spec: {
      status: 403,
      headers: {
        'x-ratelimit-remaining': '4950',
        'x-ratelimit-reset': RESET_1300,
      },
      body: { message: 'You have exceeded a secondary rate limit.' },
      stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)\n',
      exit: 1,
    },
    expectTime: /at least a minute/u,
  },
  http429: {
    spec: {
      status: 429,
      headers: {
        'retry-after': '90',
      },
      body: { message: 'Too many requests', status: '429' },
      stderr: 'gh: Too many requests (HTTP 429)\n',
      exit: 1,
    },
    expectTime: /from 12:24 UTC/u,
  },
  graphql200RateLimited: {
    spec: {
      status: 200,
      headers: {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': RESET_1300,
      },
      body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user.' }] },
      stderr: '',
      exit: 0,
    },
    expectTime: /from 13:00 UTC/u,
  },
};

function assertRateMessage(message: string, expectTime: RegExp) {
  assert.match(message, /rate-limited/iu);
  assert.match(message, /kept/iu);
  assert.match(message, expectTime);
  assert.doesNotMatch(message, /sign in|sign-in|gh auth login/iu);
  assert.doesNotMatch(message, /CANARY-HEADER|CANARY-STDERR/u);
}

test('V1.154 (a): failed closed-PR lookup never advises opening a new PR; empty [] twin still does', async (t) => {
  const { world, target, hostFor } = await setup(t);
  const startsFile = join(world.world.root, 'starts');

  const failingCases: ReadonlyArray<{
    readonly label: string;
    readonly runner: GhRunner;
    readonly expectRate: boolean;
  }> = [
    {
      label: '5xx/unavailable',
      runner: makeStandIn(world.world.file, 'closed-502.mjs', {
        status: 502,
        headers: {},
        body: { message: 'Bad Gateway' },
        stderr: 'gh: Bad Gateway (HTTP 502)\n',
        exit: 1,
      }),
      expectRate: false,
    },
    {
      label: 'non-array malformed response',
      runner: makeStandIn(world.world.file, 'closed-obj.mjs', {
        status: 200,
        headers: {},
        body: { unexpected: true },
        stderr: '',
        exit: 0,
      }),
      expectRate: false,
    },
    {
      label: 'malformed null element in closed array',
      runner: makeStandIn(world.world.file, 'closed-null-item.mjs', {
        status: 200,
        headers: {},
        body: [null],
        stderr: '',
        exit: 0,
      }),
      expectRate: false,
    },
    {
      label: 'malformed empty object in closed array',
      runner: makeStandIn(world.world.file, 'closed-empty-obj.mjs', {
        status: 200,
        headers: {},
        body: [{}],
        stderr: '',
        exit: 0,
      }),
      expectRate: false,
    },
    {
      label: 'merged closed row with null merge commit',
      runner: makeStandIn(world.world.file, 'closed-merged-null-sha.mjs', {
        status: 200,
        headers: {},
        body: [
          {
            number: 7,
            state: 'closed',
            merged: '2026-12-25T12:00:00Z',
            branch: target.branch,
            source: target.name,
            target: target.name,
            head: target.head,
            ref: 'main',
            commit: null,
          },
        ],
        stderr: '',
        exit: 0,
      }),
      expectRate: false,
    },
    {
      label: 'rate-limited 403 with reset time',
      runner: makeStandIn(world.world.file, 'closed-403.mjs', RATE_SPECS.primary403!.spec),
      expectRate: true,
    },
  ];

  for (const { label, runner, expectRate } of failingCases) {
    const baseHost = hostFor([], []);
    const host: Host = {
      ...baseHost,
      github: (program) => ({
        run: async (args, input, limit) => {
          if (args[0] === 'api' && args[3]?.includes('pulls?state=closed')) {
            return runner.run(args, input, limit);
          }
          return baseHost.github!(program).run(args, input, limit);
        },
      }),
    };
    await assert.rejects(
      deliverProject(host, target),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal, `${label}: expected CliRefusal`);
        assert.equal(error.code, 'github_unavailable', label);
        assert.doesNotMatch(error.message, /No open pull request found/u, label);
        assert.doesNotMatch(error.message, /Push this branch and open one pull request/u, label);
        assert.doesNotMatch(error.message, /sign in|sign-in|gh auth login/iu, label);
        assert.match(error.message, /already merged/u, label);
        assert.match(error.message, /inspect your pull requests on GitHub/u, label);
        assert.match(error.message, /kept/u, label);
        if (expectRate) {
          assert.match(error.message, /rate-limited/iu, label);
          assert.match(error.message, /from 13:00 UTC/u, label);
        } else {
          assert.match(error.message, /could not check/u, label);
        }
        return true;
      },
      label,
    );
  }
  assert.equal(existsSync(startsFile), false, 'no tests should run when closed lookup fails');

  // Valid twin: when pulls?state=closed succeeds with [], deliver still names the missing open PR.
  await assert.rejects(checkoutPull(hostFor([], []), target, 'deliver'), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'pull_refused');
    assert.match(error.message, /^No open pull request found for branch feature\/first to main\./u);
    return true;
  });
});

test('V1.154 (b): deliver reports all four rate-limit forms clearly and never blames sign-in; 401 and plain 403 stay distinct', async (t) => {
  const { world, target, hostFor } = await setup(t);
  const startsFile = join(world.world.root, 'starts');

  for (const [name, { spec, expectTime }] of Object.entries(RATE_SPECS)) {
    const stub = makeStandIn(world.world.file, `rate-${name}.mjs`, spec);
    const baseHost = hostFor([]);
    const host: Host = { ...baseHost, github: () => stub };
    await assert.rejects(
      deliverProject(host, target),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal, name);
        assert.equal(error.code, 'github_unavailable', name);
        assertRateMessage(error.message, expectTime);
        return true;
      },
      name,
    );
  }
  assert.equal(
    existsSync(startsFile),
    false,
    'no tests should start when first GitHub read is limited',
  );

  // Valid control 1: plain HTTP 403 (not exhausted, no Retry-After) must NOT claim rate limit.
  const plain403 = makeStandIn(world.world.file, 'plain-403.mjs', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '4950', 'x-ratelimit-reset': RESET_1300 },
    body: { message: 'Resource not accessible by integration', status: '403' },
    stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
    exit: 1,
  });
  await assert.rejects(
    deliverProject({ ...hostFor([]), github: () => plain403 }, target),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'github_unavailable');
      assert.doesNotMatch(error.message, /rate-limited/iu);
      assert.match(error.message, /Cannot reach GitHub\./u);
      return true;
    },
  );

  // Valid control 2: real HTTP 401 still advises gh auth login.
  const real401 = makeStandIn(world.world.file, 'real-401.mjs', {
    status: 401,
    headers: {},
    body: { message: 'Bad credentials', status: '401' },
    stderr: 'gh: Bad credentials (HTTP 401)\n',
    exit: 1,
  });
  await assert.rejects(
    deliverProject({ ...hostFor([]), github: () => real401 }, target),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'github_unavailable');
      assert.match(error.message, /gh auth login/u);
      assert.doesNotMatch(error.message, /rate-limited/iu);
      return true;
    },
  );
});

test('V1.154 (b): a rate limit on the open pull request lookup stops before tests start', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'command');
  const startsFile = join(world.world.root, 'starts');
  const stub = makeStandIn(world.world.file, 'preflight-403.mjs', RATE_SPECS.primary403!.spec);
  let reads = 0;
  const baseHost = hostFor([row]);
  const host: Host = {
    ...baseHost,
    github: (program) => ({
      run: async (args, input, limit) => {
        if (args[3]?.includes('/pulls?state=open&')) {
          reads++;
          return stub.run(args, input, limit);
        }
        return baseHost.github!(program).run(args, input, limit);
      },
    }),
  };

  await assert.rejects(deliverProject(host, target), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'github_unavailable');
    assertRateMessage(error.message, /from 13:00 UTC/u);
    return true;
  });
  assert.equal(reads, 1);
  assert.equal(
    existsSync(startsFile),
    false,
    'tests must not start when preflight is rate-limited',
  );
});

test('V1.154 (b): rate limit on gate read keeps saved green verification for retry with zero extra test starts', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'command');
  const startsFile = join(world.world.root, 'starts');
  const branch = landingAnswer(row.base, row.head).data.repository.defaultBranchRef;
  const gqlStub = makeStandIn(
    world.world.file,
    'gate-graphql-200.mjs',
    RATE_SPECS.graphql200RateLimited!.spec,
  );

  let limitedOnce = false;
  const makeHostWithLimit = (limitGateRead: boolean): Host => {
    const baseHost = hostFor([row]);
    return {
      ...baseHost,
      github: (program) => ({
        run: async (args, input, limit) => {
          const query = args.find((arg) => arg.startsWith('query='))?.slice(6);
          if (query === PERSONAL_QUERY) {
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  data: {
                    repository: {
                      viewerPermission: 'WRITE',
                      mergeQueue: null,
                      defaultBranchRef: branch,
                    },
                  },
                }),
              ),
            };
          }
          if (limitGateRead && query === READ_QUERY && !limitedOnce) {
            limitedOnce = true;
            return gqlStub.run(args, input, limit);
          }
          return baseHost.github!(program).run(args, input, limit);
        },
      }),
    };
  };

  await assert.rejects(deliverProject(makeHostWithLimit(true), target), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'vcs_unavailable');
    assertRateMessage(error.message, /from 13:00 UTC/u);
    return true;
  });

  assert.equal(greenDigests(world.world.home).length, 1);
  const startsAfterFirst = readFileSync(startsFile, 'utf8');
  assert.ok(startsAfterFirst.length > 0);

  // Retry once limit clears: merges cleanly while reusing the saved green record without rerunning tests.
  assert.equal(await deliverProject(makeHostWithLimit(false), target), EXIT.passed);
  assert.equal(greenDigests(world.world.home).length, 1);
  assert.equal(readFileSync(startsFile, 'utf8'), startsAfterFirst);
});

test('V1.154 (b): rate limit during post-write confirmation stops after 1 read without repeating updateRefs (acked and lost write)', async (t) => {
  for (const writeLost of [false, true] as const) {
    const { world, target, row, hostFor } = await setup(t);
    const branch = landingAnswer(row.base, row.head).data.repository.defaultBranchRef;
    const primaryStub = makeStandIn(
      world.world.file,
      `confirm-403-${writeLost ? 'lost' : 'acked'}.mjs`,
      RATE_SPECS.primary403!.spec,
    );

    let writes = 0;
    let confirmReads = 0;
    const baseHost = hostFor([row]);
    const host: Host = {
      ...baseHost,
      github: (program) => ({
        run: async (args, input, limit) => {
          const query = args.find((arg) => arg.startsWith('query='))?.slice(6);
          if (query === PERSONAL_QUERY) {
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify({
                  data: {
                    repository: {
                      viewerPermission: 'WRITE',
                      mergeQueue: null,
                      defaultBranchRef: branch,
                    },
                  },
                }),
              ),
            };
          }
          if (query === ADVANCE_MUTATION) {
            writes++;
            if (writeLost) return { exit: null, stdout: new Uint8Array() };
            return baseHost.github!(program).run(args, input, limit);
          }
          if (writes > 0 && query && query !== DEFAULT_BRANCH_QUERY) {
            confirmReads++;
            return primaryStub.run(args, input, limit);
          }
          return baseHost.github!(program).run(args, input, limit);
        },
      }),
    };

    await assert.rejects(
      deliverProject(host, target),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal);
        assert.equal(error.code, 'vcs_unavailable');
        assertRateMessage(error.message, /from 13:00 UTC/u);
        assert.match(error.message, /confirmation/u);
        assert.match(error.message, /branch update may already have landed/u);
        assert.match(error.message, /inspect the pull request/u);
        return true;
      },
      writeLost ? 'lost write' : 'acked write',
    );
    assert.equal(writes, 1, 'updateRefs must never be repeated');
    assert.equal(confirmReads, 1, 'confirmation polling must stop immediately on rate limit');
  }
});

test('V1.154 (b): doctor reports rate-limit message in operatorSteps via real ghCommand on /user, personal target, and queue settings', async (t) => {
  const world = makeWorld(t);
  const configDir = join(world.root, 'cfg');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'temrax.config.json'), JSON.stringify({ schemaVersion: 7 }));
  const teamConfigDir = join(world.root, 'team-cfg');
  mkdirSync(teamConfigDir, { recursive: true });
  writeFileSync(
    join(teamConfigDir, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'team' },
      delivery: {
        stages: [
          {
            component: 'queue-gate',
            stage: 'required',
            date: '2026-12-01',
            evidence: 'docs/check.md',
            decision: 'Require queue gate',
          },
        ],
      },
      mergeGovernance: { approvers: ['toy-owner'] },
    }),
  );

  const primaryStub = makeStandIn(world.file, 'doc-primary-403.mjs', RATE_SPECS.primary403!.spec);
  const secondaryStub = makeStandIn(
    world.file,
    'doc-secondary-no-time.mjs',
    RATE_SPECS.secondaryNoRetryAfter!.spec,
  );
  const okUserStub = makeStandIn(world.file, 'doc-user-ok.mjs', {
    status: 200,
    headers: { 'x-ratelimit-remaining': '4999' },
    body: { login: 'toy' },
    stderr: '',
    exit: 0,
  });
  const authFailStub = makeStandIn(world.file, 'doc-user-401.mjs', {
    status: 401,
    headers: {},
    body: { message: 'Bad credentials', status: '401' },
    stderr: 'gh: Bad credentials (HTTP 401)\n',
    exit: 1,
  });

  // With no --repository, doctor checks the origin of the current checkout.
  git(world.repository, ['remote', 'add', 'origin', 'https://github.com/temrax/temrax']);
  const runDoctor = async (dir: string, runner: GhRunner) => {
    const cwd = process.cwd();
    process.chdir(world.repository);
    try {
      const exit = await run(
        [
          'doctor',
          '--config-dir',
          dir,
          '--vcs',
          'github',
          '--gh',
          GH,
          '--repository-name',
          'temrax/temrax',
        ],
        { ...world.host, github: () => runner },
      );
      return { exit, report: JSON.parse(world.lines.at(-1)!) };
    } finally {
      process.chdir(cwd);
    }
  };

  // (3a) /user rate-limited with retry time -> blocked rate_limited + operatorSteps message, never sign-in.
  const userPrimary = await runDoctor(configDir, primaryStub);
  assert.equal(userPrimary.exit, EXIT.domainBlocked);
  const userCheck = userPrimary.report.checks.find(
    (entry: { id: string }) => entry.id === VCS_SETTINGS_CHECK,
  );
  assert.deepEqual(userCheck, {
    id: VCS_SETTINGS_CHECK,
    status: 'blocked',
    reason: 'rate_limited',
    detail: { retryAfter: '2026-12-25T13:00:00Z' },
  });
  assertRateMessage(userPrimary.report.operatorSteps.join('\n'), /from 13:00 UTC/u);

  // (3a-ii) /user rate-limited without retry time -> omits "from HH:MM UTC", uses "at least a minute".
  const userNoTime = await runDoctor(configDir, secondaryStub);
  assert.equal(userNoTime.exit, EXIT.domainBlocked);
  assertRateMessage(userNoTime.report.operatorSteps.join('\n'), /at least a minute/u);
  assert.doesNotMatch(userNoTime.report.operatorSteps.join('\n'), /from \d{2}:\d{2} UTC/u);

  // (3b) readPersonalTarget rate-limited (after /user succeeds).
  const personalLimited: GhRunner = {
    run: (args, input, limit) =>
      args.includes('/user')
        ? okUserStub.run(args, input, limit)
        : primaryStub.run(args, input, limit),
  };
  const personal = await runDoctor(configDir, personalLimited);
  assert.equal(personal.exit, EXIT.domainBlocked);
  assert.equal(
    personal.report.checks.find((entry: { id: string }) => entry.id === VCS_SETTINGS_CHECK)?.reason,
    'rate_limited',
  );
  assertRateMessage(personal.report.operatorSteps.join('\n'), /from 13:00 UTC/u);

  // (3c) readQueueSettings REST GET rate-limited via --include headers (team mode).
  const queueLimited = await runDoctor(teamConfigDir, primaryStub);
  assert.equal(queueLimited.exit, EXIT.domainBlocked);
  const queueCheck = queueLimited.report.checks.find(
    (entry: { id: string }) => entry.id === VCS_SETTINGS_CHECK,
  );
  assert.equal(queueCheck?.reason, 'rate_limited');
  assert.equal(queueCheck?.detail?.retryAfter, '2026-12-25T13:00:00Z');
  assertRateMessage(queueLimited.report.operatorSteps.join('\n'), /from 13:00 UTC/u);

  // Valid twin: real 401 auth failure on /user still reports gh_sign_in_required with gh auth login.
  const single = resolveConfig({ project: '{"schemaVersion":7}' });
  const signedOutChecks = await platformChecks(
    { ...world.host, github: () => authFailStub },
    { gh: GH, repository: 'temrax/temrax' },
    [single],
  );
  assert.deepEqual(signedOutChecks, [
    {
      id: VCS_SETTINGS_CHECK,
      status: 'blocked',
      reason: 'gh_sign_in_required',
      detail: { action: 'gh auth login' },
    },
  ]);
});

test('V1.192 company: init and deliver name proxy HTTP 407 and SSO 403 truthfully without leaking raw gh output', async (t) => {
  const { world, target, hostFor } = await setup(t);
  const canaries = [
    'CANARY-PROXY-HOST',
    'CANARY-SSO-TOKEN',
    'CANARY-AUTH-URL',
    'CANARY-RAW-STDERR',
  ];

  const rows: ReadonlyArray<{
    readonly label: string;
    readonly spec: StubSpec;
    readonly mustMatch: readonly RegExp[];
    readonly mustNotMatch: readonly RegExp[];
  }> = [
    {
      label: 'proxy HTTP 407 names network proxy + HTTP 407 + HTTPS_PROXY and never gh auth login',
      spec: {
        status: 407,
        headers: { 'proxy-authenticate': 'Basic realm="CANARY-PROXY-HOST"' },
        body: null,
        stderr:
          'Post "https://api.github.com/graphql": proxyconnect tcp: Proxy Authentication Required CANARY-RAW-STDERR\n',
        exit: 1,
      },
      mustMatch: [/network/iu, /proxy/iu, /HTTP 407/u, /HTTPS_PROXY/u],
      mustNotMatch: [/gh auth login|not signed in/iu],
    },
    {
      label:
        'REST SSO 403 says GitHub refused for SSO and names gh repo view without Cannot reach GitHub',
      spec: {
        status: 403,
        headers: {
          'x-github-sso':
            'required; url=https://github.com/orgs/example/sso?authorization_request=CANARY-AUTH-URL',
          'x-ratelimit-remaining': '4990',
        },
        body: {
          message:
            'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization. CANARY-SSO-TOKEN',
        },
        stderr:
          'gh: Resource protected by organization SAML enforcement. (HTTP 403) CANARY-RAW-STDERR\n',
        exit: 1,
      },
      mustMatch: [
        /GitHub refused access/u,
        /single sign-on \(SSO\)/u,
        new RegExp(`gh repo view ${target.name.replace('/', '\\/')}`, 'u'),
        /authorize/iu,
      ],
      mustNotMatch: [/Cannot reach GitHub|gh auth login/iu],
    },
    {
      label: 'GraphQL SSO 200 exit-0 error says GitHub refused for SSO and names gh repo view',
      spec: {
        status: 200,
        headers: {
          'x-github-sso':
            'required; url=https://github.com/orgs/example/sso?authorization_request=CANARY-AUTH-URL',
        },
        body: {
          errors: [
            {
              type: 'FORBIDDEN',
              message:
                'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.',
            },
          ],
        },
        stderr: '',
        exit: 0,
      },
      mustMatch: [
        /GitHub refused access/u,
        /single sign-on \(SSO\)/u,
        new RegExp(`gh repo view ${target.name.replace('/', '\\/')}`, 'u'),
      ],
      mustNotMatch: [/Cannot reach GitHub|gh auth login/iu],
    },
    {
      label:
        'GraphQL SSO 200 exit-0 FORBIDDEN with X-GitHub-SSO required header alone (generic message)',
      spec: {
        status: 200,
        headers: {
          'x-github-sso':
            'required; url=https://github.com/orgs/example/sso?authorization_request=CANARY-AUTH-URL',
        },
        body: {
          errors: [
            {
              type: 'FORBIDDEN',
              message: 'Resource not accessible by integration.',
            },
          ],
        },
        stderr: '',
        exit: 0,
      },
      mustMatch: [
        /GitHub refused access/u,
        /single sign-on \(SSO\)/u,
        new RegExp(`gh repo view ${target.name.replace('/', '\\/')}`, 'u'),
      ],
      mustNotMatch: [/Cannot reach GitHub|gh auth login/iu],
    },
    {
      label: 'plain non-SSO 403 still names internet, sign-in, repository access, and gh repo view',
      spec: {
        status: 403,
        headers: { 'x-ratelimit-remaining': '4990' },
        body: { message: 'Resource not accessible by integration', status: '403' },
        stderr: 'gh: Resource not accessible by integration (HTTP 403) CANARY-RAW-STDERR\n',
        exit: 1,
      },
      mustMatch: [
        /internet/iu,
        /sign-in/iu,
        /repository access/iu,
        new RegExp(`gh repo view ${target.name.replace('/', '\\/')}`, 'u'),
      ],
      mustNotMatch: [/HTTP 407|single sign-on/iu],
    },
    {
      label: 'control: real HTTP 401 auth failure stays gh auth login',
      spec: {
        status: 401,
        headers: {},
        body: { message: 'Bad credentials', status: '401' },
        stderr: 'gh: Bad credentials (HTTP 401) CANARY-RAW-STDERR\n',
        exit: 1,
      },
      mustMatch: [/gh auth login/u],
      mustNotMatch: [/proxy|HTTP 407|single sign-on|gh repo view/iu],
    },
  ];

  for (const [index, row] of rows.entries()) {
    const runner = makeStandIn(world.world.file, `company-gh-${index}.mjs`, row.spec);
    const stubHost = { ...hostFor([]), github: () => runner };
    for (const [stage, call] of [
      ['init checkDefaultBranch', () => checkDefaultBranch(stubHost, target)],
      ['deliver checkoutPull', () => checkoutPull(stubHost, target, 'deliver')],
    ] as const) {
      const linesStart = world.world.lines.length;
      const stdoutStart = world.world.output.stdout.length;
      const stderrStart = world.world.output.stderr.length;
      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof CliRefusal, `${row.label} (${stage})`);
        assert.equal(error.code, 'github_unavailable', `${row.label} (${stage})`);
        for (const pattern of row.mustMatch) {
          assert.match(error.message, pattern, `${row.label} (${stage}): ${error.message}`);
        }
        for (const pattern of row.mustNotMatch) {
          assert.doesNotMatch(error.message, pattern, `${row.label} (${stage}): ${error.message}`);
        }
        const serialized = JSON.stringify([
          error.message,
          world.world.lines.slice(linesStart),
          world.world.output.stdout.slice(stdoutStart),
          world.world.output.stderr.slice(stderrStart),
        ]);
        for (const canary of canaries) {
          assert.equal(serialized.includes(canary), false, `leaked ${canary}`);
        }
        return true;
      });
    }
  }
});

test('V1.154 (b): doctor /user rate limit reports rate_limited instead of gh_sign_in_required', async () => {
  const single = resolveConfig({ project: '{"schemaVersion":7}' });
  const github = { gh: GH, repository: 'temrax/temrax' };

  const limitedHost = {
    platform: process.platform,
    github: () => ({
      run: async () => ({
        exit: 1,
        stdout: new Uint8Array(),
        failure: 'rate_limit' as const,
        retryAfter: '2026-12-25T13:00:00Z',
      }),
    }),
  } as unknown as Host;

  const limitedChecks = await platformChecks(limitedHost, github, [single]);
  assert.deepEqual(limitedChecks, [
    {
      id: VCS_SETTINGS_CHECK,
      status: 'blocked',
      reason: 'rate_limited',
      detail: { retryAfter: '2026-12-25T13:00:00Z' },
    },
  ]);

  // Valid twin: real unauthenticated /user failure still reports gh_sign_in_required.
  const signedOutHost = {
    platform: process.platform,
    github: () => ({
      run: async () => ({
        exit: 4,
        stdout: new Uint8Array(),
        failure: 'auth' as const,
      }),
    }),
  } as unknown as Host;

  const signedOutChecks = await platformChecks(signedOutHost, github, [single]);
  assert.deepEqual(signedOutChecks, [
    {
      id: VCS_SETTINGS_CHECK,
      status: 'blocked',
      reason: 'gh_sign_in_required',
      detail: { action: 'gh auth login' },
    },
  ]);
});
