// Strict-reading regression tests for #502 Findings 6, 8, 9, 10, 11, and 12.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { defaultBranchAnswer } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { rememberDefaultBranch } from '../src/collection.ts';
import { cures } from '../src/cures.ts';
import { checkDefaultBranch, checkoutPull, project } from '../src/deliver.ts';
import { platformChecks, VCS_SETTINGS_CHECK } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { baseBranchMessage } from '../src/init-advice.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { redEnvironmentHint } from '../src/red-steps.ts';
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
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'pull_refused', error.message);
    assert.match(error.message, /No open pull request found/u);
    return true;
  });
});
