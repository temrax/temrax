import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { checkDefaultBranch, checkoutPull } from '../src/deliver.ts';
import {
  inspectRemoteBranches,
  parsePushOrigin,
  pushConditionally,
  type GitPushRunner,
} from '../src/git-push.ts';
import { NETWORK_WAIT_NOTICE_MS, waitForNetwork } from '../src/network-wait.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, makeWorld } from './support/world.ts';

const git = (cwd: string, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  }).trim();

test('waitForNetwork stays silent on quick answers and emits one line after 3 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const chunks: string[] = [];
  const host = {
    output(channel: 'stdout' | 'stderr', bytes: Uint8Array) {
      if (channel === 'stderr') chunks.push(Buffer.from(bytes).toString('utf8'));
    },
  };

  // Counter-case: quick answer (< 3 s) writes zero bytes.
  const fast = Promise.withResolvers<string>();
  const fastRun = waitForNetwork(host, 'github.com', 35, () => fast.promise);
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS - 1);
  assert.deepEqual(chunks, []);
  fast.resolve('ok');
  assert.equal(await fastRun, 'ok');
  t.mock.timers.tick(10_000);
  assert.deepEqual(chunks, []);

  // Slow wait (>= 3 s): writes exactly one line, then nothing more.
  const slow = Promise.withResolvers<string>();
  const slowRun = waitForNetwork(host, 'gitlab.example', 60, () => slow.promise);
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS - 1);
  assert.deepEqual(chunks, []);
  t.mock.timers.tick(1);
  assert.deepEqual(chunks, ['Waiting for gitlab.example, at most 60 seconds.\n']);
  t.mock.timers.tick(60_000);
  assert.deepEqual(chunks, ['Waiting for gitlab.example, at most 60 seconds.\n']);
  slow.resolve('done');
  assert.equal(await slowRun, 'done');
});

test('waitForNetwork preserves rejections and ignores broken stderr streams', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  // Case 1: stderr reports async error before 3 s -> notice skipped, work still succeeds.
  let onErr: (() => void) | undefined;
  let unsubscribed = false;
  let calls = 0;
  const asyncBrokenHost = {
    output() {
      calls += 1;
    },
    onStderrError(listener: () => void) {
      onErr = listener;
      return () => {
        unsubscribed = true;
      };
    },
  };
  const pending1 = Promise.withResolvers<number>();
  const run1 = waitForNetwork(asyncBrokenHost, 'api.openai.com', 15, () => pending1.promise);
  onErr?.();
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(calls, 0);
  pending1.resolve(42);
  assert.equal(await run1, 42);
  assert.equal(unsubscribed, true);

  // Case 2: host.output throws synchronously on stderr -> swallowed, rejection still propagates.
  const syncBrokenHost = {
    output() {
      throw Object.assign(new Error('EPIPE'), { code: 'EPIPE' });
    },
  };
  const pending2 = Promise.withResolvers<void>();
  const run2 = waitForNetwork(syncBrokenHost, 'github.com', 120, () => pending2.promise);
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  const boom = new Error('network failed');
  pending2.reject(boom);
  await assert.rejects(run2, (err) => err === boom);
});

test('non-GitHub deliver transport emits one wait line only when slow (first contact & push)', async (t) => {
  const world = makeWorld(t);
  const repoDir = join(world.root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(repoDir, 'a.txt'), 'hello\n');
  git(repoDir, 'add', 'a.txt');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  const base = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'switch', '--quiet', '-c', 'feat/x');
  writeFileSync(join(repoDir, 'a.txt'), 'hello2\n');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-am', 'feat');
  const head = git(repoDir, 'rev-parse', 'HEAD');

  const parsed = parsePushOrigin('https://gitlab.example/team/demo.git');
  assert.equal(parsed.kind, 'push');
  const repo = { repository: repoDir, git: gitPath() };

  t.mock.timers.enable({ apis: ['setTimeout'] });

  // Fast first contact -> zero wait lines.
  const fastRunner = (): GitPushRunner => ({
    async run() {
      return {
        exit: 0,
        stdout: `ref: refs/heads/main\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/feat/x\n`,
        stderr: '',
      };
    },
  });
  const fastState = await inspectRemoteBranches(
    { ...world.host, gitPush: fastRunner },
    repo,
    parsed.origin,
    'feat/x',
    'sha1',
  );
  assert.equal(fastState.target, 'main');
  assert.equal(world.output.stderr, '');

  // Slow first contact (>= 3 s) -> exact one wait line.
  const contactStarted = Promise.withResolvers<void>();
  const slowContact = Promise.withResolvers<{
    exit: number | null;
    stdout: string;
    stderr: string;
  }>();
  const slowContactRun = inspectRemoteBranches(
    {
      ...world.host,
      gitPush: () => ({
        run() {
          contactStarted.resolve();
          return slowContact.promise;
        },
      }),
    },
    repo,
    parsed.origin,
    'feat/x',
    'sha1',
  );
  await contactStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(world.output.stderr, 'Waiting for gitlab.example, at most 60 seconds.\n');
  slowContact.resolve({
    exit: 0,
    stdout: `ref: refs/heads/main\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/feat/x\n`,
    stderr: '',
  });
  await slowContactRun;

  // Slow push (>= 3 s) -> exact one wait line during pushConditionally.
  const pushWorld = makeWorld(t);
  const pushStarted = Promise.withResolvers<void>();
  const slowPush = Promise.withResolvers<{
    exit: number | null;
    stdout: string;
    stderr: string;
  }>();
  const slowPushRun = pushConditionally(
    {
      ...pushWorld.host,
      gitPush: () => ({
        run() {
          pushStarted.resolve();
          return slowPush.promise;
        },
      }),
    },
    repo,
    parsed.origin,
    { target: 'main', base, head },
  );
  await pushStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(pushWorld.output.stderr, 'Waiting for gitlab.example, at most 60 seconds.\n');
  slowPush.resolve({ exit: 128, stdout: '', stderr: 'fatal: unable to access' });
  const pushOutcome = await slowPushRun;
  assert.equal(pushOutcome.outcome, 'refused');
});

test('keys set emits one wait line on slow vendor check and stays silent on fast check', async (t) => {
  const world = makeWorld(t);
  const key = 'openai-wait-test-value-1';
  const okBody = JSON.stringify({ data: [{ id: 'gpt-5' }], has_more: false });

  // Fast check: 0 bytes on stderr.
  const fastExit = await run(['keys', 'set', 'openai'], {
    ...world.host,
    terminal: () => ({
      show() {},
      ask: async () => null,
      askHidden: async () => key,
    }),
    transport: async () => new Response(okBody, { status: 200 }),
  });
  assert.equal(fastExit, EXIT.passed, world.lines.at(-1));
  assert.equal(world.output.stderr, '');
  assert.match(world.lines.at(-1) ?? '', /Connected: OpenAI accepts this key\./u);

  // Slow check (>= 3 s): 1 wait line on stderr, identical stdout.
  const slowWorld = makeWorld(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<Response>();
  const slowExitPromise = run(['keys', 'set', 'openai'], {
    ...slowWorld.host,
    terminal: () => ({
      show() {},
      ask: async () => null,
      askHidden: async () => key,
    }),
    transport() {
      started.resolve();
      return gate.promise;
    },
  });
  await started.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(
    slowWorld.output.stderr,
    'Waiting for api.openai.com, up to 15 seconds for each answer.\n',
  );
  gate.resolve(new Response(okBody, { status: 200 }));
  assert.equal(await slowExitPromise, EXIT.passed);
  assert.match(slowWorld.lines.at(-1) ?? '', /Connected: OpenAI accepts this key\./u);
});

test('observe --fetch on GitHub remote warns when fetch fails and stays silent when fast', async (t) => {
  const world = makeWorld(t);
  const repoDir = join(world.root, 'gh-repo');
  const obsRoot = join(world.root, 'obs');
  const emptyResults = join(world.root, 'empty-results');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(obsRoot, { recursive: true });
  mkdirSync(emptyResults, { recursive: true });

  git(repoDir, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(
    join(repoDir, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  );
  git(repoDir, 'add', 'temrax.config.json');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  const mainTip = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/example-org/synth-wait.git');
  git(repoDir, 'update-ref', 'refs/remotes/origin/main', mainTip);
  git(repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  // Untrusted repo config key forces fetchMain to return false immediately without touching network.
  git(repoDir, 'config', 'core.sshCommand', 'false');

  const exit = await run(
    [
      'observe',
      '--repository',
      repoDir,
      '--root',
      obsRoot,
      '--fetch',
      '--verify-results',
      emptyResults,
    ],
    world.host,
  );
  assert.equal(exit, EXIT.passed);
  assert.match(
    world.output.stderr,
    /Could not fetch main from github\.com\. Run "git fetch origin" and then "temrax observe" instead\./u,
  );
  assert.doesNotMatch(world.output.stderr, /Waiting for /u);
});

test('non-GitHub wait notices omit explicit port in inspectRemoteBranches and pushConditionally', async (t) => {
  const world = makeWorld(t);
  const repoDir = join(world.root, 'port-repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(repoDir, 'a.txt'), 'hello\n');
  git(repoDir, 'add', 'a.txt');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  const base = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'switch', '--quiet', '-c', 'feat/port');
  writeFileSync(join(repoDir, 'a.txt'), 'hello2\n');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-am', 'feat');
  const head = git(repoDir, 'rev-parse', 'HEAD');

  const parsed = parsePushOrigin('https://gitlab.example:8443/team/demo.git');
  assert.equal(parsed.kind, 'push');
  assert.equal(parsed.origin.displayHost, 'gitlab.example:8443');
  assert.equal(parsed.origin.host, 'gitlab.example');
  const repo = { repository: repoDir, git: gitPath() };

  t.mock.timers.enable({ apis: ['setTimeout'] });

  const contactStarted = Promise.withResolvers<void>();
  const slowContact = Promise.withResolvers<{
    exit: number | null;
    stdout: string;
    stderr: string;
  }>();
  const contactRun = inspectRemoteBranches(
    {
      ...world.host,
      gitPush: () => ({
        run() {
          contactStarted.resolve();
          return slowContact.promise;
        },
      }),
    },
    repo,
    parsed.origin,
    'feat/port',
    'sha1',
  );
  await contactStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(world.output.stderr, 'Waiting for gitlab.example, at most 60 seconds.\n');
  slowContact.resolve({
    exit: 0,
    stdout: `ref: refs/heads/main\tHEAD\n${base}\tHEAD\n${head}\trefs/heads/feat/port\n`,
    stderr: '',
  });
  await contactRun;

  const pushWorld = makeWorld(t);
  const pushStarted = Promise.withResolvers<void>();
  const slowPush = Promise.withResolvers<{
    exit: number | null;
    stdout: string;
    stderr: string;
  }>();
  const pushRun = pushConditionally(
    {
      ...pushWorld.host,
      gitPush: () => ({
        run() {
          pushStarted.resolve();
          return slowPush.promise;
        },
      }),
    },
    repo,
    parsed.origin,
    { target: 'main', base, head },
  );
  await pushStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(pushWorld.output.stderr, 'Waiting for gitlab.example, at most 60 seconds.\n');
  slowPush.resolve({ exit: 128, stdout: '', stderr: 'fatal: unable to access' });
  await pushRun;
});

test('observe --fetch emits hostname-only wait notice during a real delayed local fetch and prints one git fetch origin on failed GitHub fetch without tracking branch', async (t) => {
  // Part 1: real local TCP server on ephemeral port holds the fetch connection open until
  // the wait-notice timer fires (event-driven, zero fixed waits), asserting hostname without port.
  const sockets: Socket[] = [];
  const connected = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    sockets.push(socket);
    connected.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;

  const slowWorld = makeWorld(t);
  const slowRepo = join(slowWorld.root, 'slow-fetch-repo');
  const slowObsRoot = join(slowWorld.root, 'slow-obs');
  const slowResults = join(slowWorld.root, 'slow-results');
  mkdirSync(slowRepo, { recursive: true });
  mkdirSync(slowObsRoot, { recursive: true });
  mkdirSync(slowResults, { recursive: true });
  git(slowRepo, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(
    join(slowRepo, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  );
  git(slowRepo, 'add', 'temrax.config.json');
  git(slowRepo, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  const tip = git(slowRepo, 'rev-parse', 'HEAD');
  git(slowRepo, 'remote', 'add', 'origin', `https://127.0.0.1:${port}/team/demo.git`);
  git(slowRepo, 'update-ref', 'refs/remotes/origin/main', tip);
  git(slowRepo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slowRun = run(
    [
      'observe',
      '--repository',
      slowRepo,
      '--root',
      slowObsRoot,
      '--fetch',
      '--verify-results',
      slowResults,
    ],
    slowWorld.host,
  );
  let slowExit: number;
  try {
    await connected.promise;
    t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
    assert.match(slowWorld.output.stderr, /^Waiting for 127\.0\.0\.1, at most 35 seconds\.\n/u);
    assert.doesNotMatch(
      slowWorld.output.stderr,
      new RegExp(`Waiting for 127\\.0\\.0\\.1:${port}`, 'u'),
    );
  } finally {
    for (const s of sockets) s.destroy();
    slowExit = await slowRun;
  }
  assert.equal(slowExit, EXIT.passed);
  assert.match(slowWorld.output.stderr, /Could not fetch main from /u);

  // Part 2: failed GitHub observe --fetch without a tracking branch names "git fetch origin" once.
  const noTrackWorld = makeWorld(t);
  const noTrackRepo = join(noTrackWorld.root, 'gh-no-track');
  const noTrackObsRoot = join(noTrackWorld.root, 'no-track-obs');
  const noTrackResults = join(noTrackWorld.root, 'no-track-results');
  mkdirSync(noTrackRepo, { recursive: true });
  mkdirSync(noTrackObsRoot, { recursive: true });
  mkdirSync(noTrackResults, { recursive: true });
  git(noTrackRepo, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(noTrackRepo, 'a.txt'), 'one\n');
  git(noTrackRepo, 'add', 'a.txt');
  git(noTrackRepo, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  git(noTrackRepo, 'remote', 'add', 'origin', 'https://github.com/example-org/no-track.git');
  git(noTrackRepo, 'config', 'core.sshCommand', 'false');

  const noTrackExit = await run(
    [
      'observe',
      '--repository',
      noTrackRepo,
      '--root',
      noTrackObsRoot,
      '--fetch',
      '--verify-results',
      noTrackResults,
    ],
    noTrackWorld.host,
  );
  assert.equal(noTrackExit, EXIT.refused);
  const refusal = JSON.parse(noTrackWorld.lines.at(-1)!);
  assert.equal(refusal.refusal, 'repository_unreadable', JSON.stringify(refusal));
  const matches = String(refusal.message ?? '').match(/git fetch origin/gu) ?? [];
  assert.equal(matches.length, 1, JSON.stringify(refusal));
});

test('GitHub deliver and init first contact emits one wait line only when slow', async (t) => {
  const world = makeWorld(t);
  const repoDir = join(world.root, 'gh-deliver');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(repoDir, 'a.txt'), 'one\n');
  git(repoDir, 'add', 'a.txt');
  git(repoDir, 'commit', '--quiet', '--no-gpg-sign', '-m', 'init');
  const tip = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/example-org/demo.git');
  const target = {
    repo: { repository: repoDir, git: gitPath() },
    gh: 'gh',
    name: 'example-org/demo',
    githubHost: 'github.com',
    hostBranch: undefined,
    branch: 'main',
    head: tip,
  };
  const ghDefaultBranchJson = Buffer.from(
    JSON.stringify({
      data: {
        repository: {
          nameWithOwner: 'example-org/demo',
          defaultBranchRef: { name: 'main', target: { oid: tip } },
        },
      },
    }),
    'utf8',
  );

  t.mock.timers.enable({ apis: ['setTimeout'] });

  // Fast defaultBranch (used by init & deliver): 0 bytes stderr.
  await checkDefaultBranch(
    {
      ...world.host,
      github: () => ({
        run: async () => ({ exit: 0, stdout: ghDefaultBranchJson }),
      }),
    },
    target,
  );
  assert.equal(world.output.stderr, '');

  // Slow defaultBranch (>= 3 s): 1 wait line on stderr, identical success.
  const defaultStarted = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<{ exit: number | null; stdout: Uint8Array }>();
  const slowInitCheck = checkDefaultBranch(
    {
      ...world.host,
      github: () => ({
        run() {
          defaultStarted.resolve();
          return gate.promise;
        },
      }),
    },
    target,
  );
  await defaultStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(world.output.stderr, 'Waiting for github.com, at most 120 seconds.\n');
  gate.resolve({ exit: 0, stdout: ghDefaultBranchJson });
  await slowInitCheck;

  // Slow checkoutPull readGithub call (>= 3 s): emits wait line and still resolves refusal identically.
  const pullWorld = makeWorld(t);
  const pullsStarted = Promise.withResolvers<void>();
  const pullsGate = Promise.withResolvers<{ exit: number | null; stdout: Uint8Array }>();
  let call = 0;
  const pullPromise = checkoutPull(
    {
      ...pullWorld.host,
      github: () => ({
        run() {
          call += 1;
          if (call === 1) return Promise.resolve({ exit: 0, stdout: ghDefaultBranchJson });
          pullsStarted.resolve();
          return pullsGate.promise;
        },
      }),
    },
    { ...target, branch: 'feat/demo' },
    'deliver',
  );
  await pullsStarted.promise;
  t.mock.timers.tick(NETWORK_WAIT_NOTICE_MS);
  assert.equal(pullWorld.output.stderr, 'Waiting for github.com, at most 120 seconds.\n');
  pullsGate.resolve({ exit: 0, stdout: Buffer.from('[]', 'utf8') });
  await assert.rejects(
    pullPromise,
    (err: unknown) => (err as { code?: string })?.code === 'pull_refused',
  );
});
