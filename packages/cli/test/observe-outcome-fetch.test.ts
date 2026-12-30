import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalGovernanceText } from '@temrax/schema/governance';
import { canonicalJson } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { fetchBranch, fetchGitHostMain, fetchMain, startCollection } from '../src/collection.ts';
import type { GitPushRunner } from '../src/git-push.ts';
import { accountHome } from './support/account-home.ts';
import { runRealGit } from './support/git-host.ts';
import { git } from './support/observed.ts';
import { gitPath, makeWorld } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import { commit, digest, project, PULL, put, storeFast } from './support/observe-outcome.ts';

const GITHUB = 'https://github.com/';

function windowsKeeperPaths(): { readonly python: string; readonly keeper: string } {
  const root = fileURLToPath(new URL('../../keeper-win32-x64', import.meta.url));
  const python = join(root, 'runtime', 'python.exe');
  const keeper = join(root, 'keeper.py');
  assert.equal(existsSync(python), true, `missing Windows keeper Python: ${python}`);
  assert.equal(existsSync(keeper), true, `missing Windows keeper script: ${keeper}`);
  return { python, keeper };
}

function readWindowsBirth(pid: number): string {
  const { python, keeper } = windowsKeeperPaths();
  const result = spawnSync(python, ['-I', '-S', '-B', keeper, 'birth', String(pid)], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
  });
  assert.equal(result.status, 0, `keeper birth failed for pid ${pid}: ${result.stderr}`);
  const birth = result.stdout.trim();
  assert.match(birth, /^\d+$/u, `unexpected keeper birth output for pid ${pid}: ${birth}`);
  return birth;
}

function windowsIdentityStatus(pid: number, birth: string): number | null {
  const { python, keeper } = windowsKeeperPaths();
  return spawnSync(python, ['-I', '-S', '-B', keeper, 'identity', String(pid), birth], {
    windowsHide: true,
    timeout: 120_000,
  }).status;
}

test('the collection after a delivery fetches the landing, and a missing origin changes nothing', async (t) => {
  const cleanups: (() => void)[] = [];
  // Registered before `project()` so server and environment teardown always runs before `removeAll`.
  t.after(() => {
    for (const runCleanup of cleanups.reverse()) runCleanup();
  });
  const { world, repository } = project(t, 'tests', false);
  const landed = git(repository, null, 'rev-parse', 'refs/remotes/origin/main');
  const known = git(repository, null, 'rev-parse', 'main');
  const origin = join(world.root, 'origin.git');
  git(repository, null, 'clone', '--quiet', '--bare', repository, origin);
  // Another pull request has landed since. The collection asks about the delivered one only.
  const tree = git(repository, null, 'rev-parse', `${landed}^{tree}`);
  const later = git(
    origin,
    '2030-01-02T04:00:00Z',
    'commit-tree',
    tree,
    '-p',
    landed,
    '-m',
    'Next (#9)',
  );
  git(origin, null, 'update-ref', 'refs/heads/main', later);
  // What else is new there is not asked for.
  git(origin, null, 'update-ref', 'refs/heads/other', landed);
  git(origin, null, 'update-ref', 'refs/tags/new', landed);
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', known);
  // The very command that `temrax deliver` starts, with a GitHub that does not answer.
  let command: readonly string[] = [];
  const background = (argv: readonly string[]) => (command = argv);
  const delivered = { checkout: repository, name: 'toy-org/toy-repo', pullRequest: PULL };
  const programs = { git: gitPath(), gh: join(world.root, 'gh') };
  accountHome(t, world.home);
  startCollection({ ...world.host, background }, { ...delivered, ...programs });
  const asked: string[] = [];
  const github = () => ({
    run: async (args: readonly string[], input: Uint8Array | null) => {
      asked.push(`${args.join(' ')} ${Buffer.from(input ?? [])}`);
      return { exit: 1, stdout: new Uint8Array() };
    },
  });
  const collected = async (source: 'mirror' | 'github' | 'landed' = 'mirror') => {
    // The local mirrors exercise Git, but cannot authorize an explicit GitHub adapter.
    if (source === 'mirror') {
      const before = asked.length;
      assert.equal(await run(command, { ...world.host, github }), EXIT.refused);
      assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'github_host_mismatch');
      assert.equal(asked.length, before);
    }
    const argv =
      source === 'mirror'
        ? ['observe', '--repository', repository, '--fetch', '--git', programs.git]
        : source === 'landed'
          ? command.filter((arg) => arg !== '--fetch')
          : command;
    assert.equal(await run(argv, { ...world.host, github }), EXIT.passed, world.lines.at(-1));
    const { collect, deliveries } = JSON.parse(world.lines.at(-1)!);
    assert.equal(collect, 'collected');
    return deliveries;
  };
  const local = () => [
    git(repository, null, 'for-each-ref', '--exclude=refs/remotes/origin/main'),
    git(repository, null, 'rev-parse', 'HEAD'),
    git(repository, null, 'status', '--porcelain'),
  ];
  const untouched = local();
  // What the user set for a fetch by hand would move, make or delete other refs.
  for (const ref of ['refs/remotes/origin/gone', 'refs/tags/own'])
    git(repository, null, 'update-ref', ref, known);
  untouched[0] = local()[0]!;
  git(repository, null, 'remote', 'add', 'origin', join(world.root, 'nowhere.git'));
  assert.equal(await collected(), 0);
  // The fetch below the check of the configuration.
  const main = 'refs/remotes/origin/main';
  const fetched = () => fetchBranch(repository, main, programs, null, 'github.com');
  // An origin that wants a password: nobody is there, so every configured way to get one stays shut.
  const slashes = (path: string) => path.replaceAll('\\', '/');
  const program = (
    path: string,
    text = `echo started >> "${slashes(join(world.root, 'started'))}"`,
  ) => {
    put(path, `#!/bin/sh\n${text}\n`);
    chmodSync(path, 0o755);
    return slashes(path);
  };
  const requests: (string | undefined)[] = [];
  const server = createServer(({ headers }, response) => {
    requests.push(headers.authorization ?? headers['x-toy']?.toString());
    response.writeHead(401, { 'www-authenticate': 'Basic realm="toy"' }).end();
  });
  const sockets = new Set<{ destroy(): void }>();
  // As a proxy it notes the host that is asked over HTTPS, and lets nobody through.
  const proxied: (string | undefined)[] = [];
  server.on('connect', ({ url }, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const priorHttpsProxy = process.env.HTTPS_PROXY;
  const priorGitDir = process.env.GIT_DIR;
  cleanups.push(() => {
    if (priorHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = priorHttpsProxy;
    if (priorGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = priorGitDir;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
    server.unref();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = program(join(world.root, 'ask'));
  git(repository, null, 'config', 'credential.helper', ask);
  git(repository, null, 'config', `credential.${address}.helper`, `!'${ask}'`);
  git(repository, null, 'config', 'core.askPass', ask);
  git(repository, null, 'config', 'core.sshCommand', ask);
  git(repository, null, 'config', 'http.extraHeader', 'X-Toy: of another configuration');
  git(repository, null, 'remote', 'set-url', 'origin', `${address}/toy.git`);
  await fetched();
  assert.deepEqual(requests, [undefined]);
  // Only the GitHub CLI of the delivery answers, with the sign-in it holds.
  const answer = "printf 'username=toy\\npassword=example\\n'";
  program(programs.gh, `test "$*" = "auth git-credential get" && ${answer}`);
  await fetched();
  const signIn = Buffer.from('toy:example').toString('base64');
  assert.equal(requests.at(-1), `Basic ${signIn}`);
  git(repository, null, 'remote', 'set-url', 'origin', 'git@example.invalid:toy-org/toy-repo.git');
  await fetched();
  // For a project on GitHub nothing but HTTPS counts, whatever its address is replaced with.
  const { length } = requests;
  git(repository, null, 'config', `url.${address}/.insteadOf`, GITHUB);
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo', 'github.com');
  assert.equal(requests.length, length);
  // The tests of the project can write its configuration after `deliver` has checked it. With a
  // setting that can name a program, the collection asks nobody.
  git(repository, null, 'remote', 'set-url', 'origin', `${address}/toy.git`);
  assert.equal(await collected(), 0);
  assert.equal(requests.length, length);
  for (const section of ['http', 'credential', `credential.${address}`, `url.${address}/`])
    git(repository, null, 'config', '--remove-section', section);
  for (const key of ['core.askPass', 'core.sshCommand'])
    git(repository, null, 'config', '--unset', key);
  assert.equal(await collected(), 0);
  assert.ok(requests.length > length);
  // An origin on GitHub is read over HTTPS, also when its address is one for SSH. A section named
  // like that address is now refused by `untrustedConfigurationKeys` (`fetchMain` never touches
  // the network), and below that check `fetchBranch` still ignores it and leads nowhere else.
  for (const [key, value] of [
    ['url', origin],
    ['uploadpack', ask],
  ])
    git(repository, null, 'config', `remote.${GITHUB}toy-org/toy-repo.git.${key}`, value!);
  git(repository, null, 'remote', 'set-url', 'origin', 'git@github.com:toy-org/toy-repo.git');
  process.env.HTTPS_PROXY = address;
  assert.equal(await collected('github'), 0);
  assert.deepEqual([...new Set(proxied)], []);
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo', 'github.com');
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
  git(repository, null, 'config', '--remove-section', `remote.${GITHUB}toy-org/toy-repo.git`);
  proxied.length = 0;
  assert.equal(await collected('github'), 0);
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
  proxied.length = 0;
  await fetchBranch(
    repository,
    'refs/remotes/origin/develop',
    programs,
    'toy-org/toy-repo',
    'git.example.org',
  );
  assert.deepEqual([...new Set(proxied)], ['git.example.org:443']);
  delete process.env.HTTPS_PROXY;
  assert.equal(git(repository, null, 'rev-parse', main), known);
  // A remote-tracking branch that stands for another branch would move that one.
  git(repository, null, 'remote', 'set-url', 'origin', origin);
  git(repository, null, 'branch', 'side', known);
  git(repository, null, 'symbolic-ref', main, 'refs/heads/side');
  assert.equal(await collected(), 0);
  assert.equal(git(repository, null, 'rev-parse', 'side'), known);
  git(repository, null, 'symbolic-ref', '--delete', main);
  git(repository, null, 'update-ref', main, known);
  git(repository, null, 'branch', '-D', 'side');
  // Its hooks stay out as well, and so does the program that a remote names for a folder:
  // `fetchMain` refuses while `remote.origin.uploadpack` is set, and `fetchBranch` ignores it.
  program(join(world.root, 'hooks', 'reference-transaction'));
  git(repository, null, 'config', 'core.hooksPath', join(world.root, 'hooks'));
  for (const [name, value] of [
    ['remote.origin.uploadpack', ask],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ['remote.origin.fetch', '+refs/heads/main:refs/heads/copy'],
    ['remote.origin.tagOpt', '--tags'],
  ])
    git(repository, null, 'config', '--add', name!, value!);
  git(repository, null, 'remote', 'set-url', 'origin', origin);
  // A variable of a surrounding Git call would send the fetch to another repository.
  process.env.GIT_DIR = join(world.root, 'nowhere.git');
  const noHooks = `core.hooksPath=${join(world.root, 'none')}`;
  assert.equal(await collected(), 0);
  assert.equal(git(repository, null, 'rev-parse', main), known);
  await fetched();
  assert.equal(git(repository, null, 'rev-parse', main), later);
  git(repository, null, '-c', noHooks, 'update-ref', main, known);
  git(repository, null, 'config', '--unset', 'remote.origin.uploadpack');
  assert.equal(await collected(), 2);
  // The settings of an ordinary project do not keep it from the fetch. Two of them clean up during a
  // fetch by hand; here the branch that the remote no longer has and the user's own tag stay.
  git(repository, null, '-c', noHooks, 'update-ref', main, known);
  for (const [key, value] of HARMLESS) git(repository, null, 'config', key, value);
  await fetchMain(repository, main, programs, null, 'github.com');
  assert.equal(git(repository, null, 'rev-parse', main), later);
  delete process.env.GIT_DIR;
  // Ask the real adapter about the fetched commits with a matching origin and recorded answers.
  git(repository, null, 'remote', 'set-url', 'origin', 'git@github.com:toy-org/toy-repo.git');
  assert.equal(await collected('landed'), 2);
  // Only the remote-tracking branch moved, and GitHub was asked about this one pull request.
  assert.deepEqual(local(), untouched);
  assert.ok(!existsSync(join(world.root, 'started')));
  assert.ok(!existsSync(join(repository, '.git', 'FETCH_HEAD')));
  assert.ok(asked.length > 0);
  assert.deepEqual(
    asked.filter((call) => !/number=3\b|pulls\/3\b/u.test(call)),
    [],
  );
});

test('a fetch asks no other remote for a missing object', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  // Git sends only what changed in a long file and needs its earlier text to build the new one.
  const text = 'A line.\n'.repeat(400);
  commit(origin, '2030-01-02T03:59:00Z', 'long.txt', text);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'long.txt', `${text}Next.`);
  // A partial clone whose other remote names a program of its own.
  const ran = join(world.root, 'ran');
  const program = put(join(world.root, 'program'), `#!/bin/sh\necho ran > "${ran}"\n`);
  chmodSync(program, 0o755);
  for (const [key, value] of [
    ['core.repositoryFormatVersion', '1'],
    ['extensions.partialClone', 'other'],
    ['remote.other.promisor', 'true'],
    ['remote.other.url', origin],
    ['remote.other.uploadpack', program.replaceAll('\\', '/')],
  ])
    git(local, null, 'config', key!, value!);
  const blob = git(local, null, 'rev-parse', 'HEAD:long.txt');
  rmSync(join(local, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.ok(!existsSync(ran));
});

test('the fetch itself asks no other remote, where plain Git starts the program that it names', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  // Git sends only what changed in a long file and needs its earlier text to build the new one.
  const text = 'A line.\n'.repeat(400);
  commit(origin, '2030-01-02T03:59:00Z', 'long.txt', text);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'long.txt', `${text}Next.`);
  // A partial clone whose other remote names a program of its own.
  const ran = join(world.root, 'ran');
  const program = put(join(world.root, 'program'), `#!/bin/sh\necho ran > "${ran}"\n`);
  chmodSync(program, 0o755);
  for (const [key, value] of [
    ['core.repositoryFormatVersion', '1'],
    ['extensions.partialClone', 'other'],
    ['remote.other.promisor', 'true'],
    ['remote.other.url', origin],
    ['remote.other.uploadpack', program.replaceAll('\\', '/')],
  ])
    git(local, null, 'config', key!, value!);
  const blob = git(local, null, 'rev-parse', 'HEAD:long.txt');
  const object = join(local, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  const kept = join(world.root, 'kept');
  renameSync(object, kept);
  // Git by itself starts it for the missing text, so the file would show it.
  spawnSync(gitPath(), ['-C', local, 'fetch', '--quiet', 'origin'], { stdio: 'ignore' });
  assert.ok(existsSync(ran));
  rmSync(ran);
  // `fetchMain` refuses before it fetches, because the configuration names a program.
  const known = git(local, null, 'rev-parse', main);
  await fetchBranch(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.ok(!existsSync(ran));
  // The new commit cannot be built without the text. With it, the same fetch brings that commit.
  assert.equal(git(local, null, 'rev-parse', main), known);
  renameSync(kept, object);
  await fetchBranch(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.equal(git(local, null, 'rev-parse', main), git(origin, null, 'rev-parse', 'HEAD'));
  assert.notEqual(git(local, null, 'rev-parse', main), known);
  assert.ok(!existsSync(ran));
});

test('the collection fetches nothing while any setting of the closed list is there', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'next.txt', 'Next.');
  const known = git(local, null, 'rev-parse', main);
  const own = join(local, '.git', 'config');
  const before = readFileSync(own, 'utf8');
  // One key of each point: H1 with its six, H2, H3, H4 with its three, H5 with its two.
  for (const key of [
    ...['uploadpack', 'receivepack', 'vcs', 'proxy', 'proxyAuthMethod', 'serverOption'].map(
      (name) => `remote.origin.${name}`,
    ),
    'remote.a/b.url',
    'remote.example',
    'branch.main.mergeOptions',
    'branch..remote',
    'branch.example',
    'lfs.url',
    'filter.example.clean',
  ]) {
    git(local, null, 'config', key, 'x');
    await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
    assert.equal(git(local, null, 'rev-parse', main), known, key);
    writeFileSync(own, before);
  }
  // Without them the same call brings the new commit.
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.equal(git(local, null, 'rev-parse', main), git(origin, null, 'rev-parse', 'HEAD'));
  assert.notEqual(git(local, null, 'rev-parse', main), known);
});

/** Real-clock deadline that stays active even while `t.mock.timers` mocks `setTimeout`. */
function withinRealTime<T>(
  promise: Promise<T>,
  milliseconds: number,
  label: string,
  schedule: typeof globalThis.setTimeout,
  cancel: typeof globalThis.clearTimeout,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const limit = schedule(
      () => reject(new Error(`${label} after ${milliseconds} ms`)),
      milliseconds,
    );
    limit.unref();
    promise.then(
      (value) => {
        cancel(limit);
        resolve(value);
      },
      (error) => {
        cancel(limit);
        reject(error);
      },
    );
  });
}

test('the fetch for a project on GitHub asks no other address for a missing object either', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  // As a proxy it lets nobody through, so no call leaves this computer.
  const proxied: (string | undefined)[] = [];
  const sockets = new Set<{ destroy(): void }>();
  const server = createServer().on('connect', ({ url }, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const priorHttpsProxy = process.env.HTTPS_PROXY;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    // Git asks the GitHub CLI for the password of a proxy that names a user, and starts it with its own
    // environment. There stands whether it would ask the remotes of the project for an object.
    process.env.HTTPS_PROXY = `http://toy@127.0.0.1:${port}`;
    const told = join(world.root, 'told');
    const lines = ['#!/bin/sh', `echo "$GIT_NO_LAZY_FETCH" > "${told.replaceAll('\\', '/')}"`];
    const gh = put(
      join(world.root, 'gh'),
      [...lines, "printf 'username=toy\\npassword=example\\n'", ''].join('\n'),
    );
    chmodSync(gh, 0o755);
    const programs = { git: gitPath(), gh: gh.replaceAll('\\', '/') };
    await fetchMain(
      repository,
      'refs/remotes/origin/main',
      programs,
      'toy-org/toy-repo',
      'github.com',
    );
    assert.deepEqual([...new Set(proxied)], ['github.com:443']);
    assert.equal(readFileSync(told, 'utf8').trim(), '1');
  } finally {
    if (priorHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = priorHttpsProxy;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
    server.unref();
  }
});

test('a fetch that gets no answer ends with every program it started', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const connections: Promise<unknown>[] = [];
  const sockets = new Set<Socket>();
  const keepAlives = new Set<ReturnType<typeof setInterval>>();
  let connected = () => {};
  const first = new Promise<void>((done) => (connected = done));
  const server = createNetServer((socket) => {
    sockets.add(socket);
    // Keep sending unfinished HTTP response body bytes above `http.lowSpeedLimit=1` (libcurl
    // counts body bytes, not headers) so Git's own `http.lowSpeedTime=30` fallback cannot end
    // the fetch on its own; only the tree stop can.
    let started = false;
    let drip: ReturnType<typeof setInterval> | undefined;
    const stopDrip = () => {
      if (drip !== undefined) {
        realClearInterval(drip);
        keepAlives.delete(drip);
        drip = undefined;
      }
    };
    socket.on('data', () => {
      if (started) return;
      started = true;
      socket.write(
        'HTTP/1.1 200 OK\r\nContent-Type: application/x-git-upload-pack-advertisement\r\nContent-Length: 60000\r\n\r\n',
      );
      socket.write('000c# hold!\n');
      drip = realSetInterval(() => {
        if (!socket.destroyed) socket.write('000c# hold!\n');
      }, 1_000);
      drip.unref();
      keepAlives.add(drip);
      connected();
    });
    socket.on('error', stopDrip);
    connections.push(
      new Promise((closed) =>
        socket.on('close', () => {
          stopDrip();
          sockets.delete(socket);
          closed(undefined);
        }),
      ),
    );
  });
  const { SystemRoot } = process.env;
  let timersEnabled = false;
  let fetchSettled = false;
  let fetched: Promise<boolean> | undefined;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
    // A foreign folder that looks like Windows. Its program would leave Git alone.
    const system = join(world.root, 'foreign', 'System32');
    mkdirSync(system, { recursive: true });
    if (SystemRoot !== undefined) {
      copyFileSync(join(SystemRoot, 'System32', 'where.exe'), join(system, 'taskkill.exe'));
      process.env.SystemRoot = dirname(system);
    }
    t.mock.timers.enable({ apis: ['setTimeout'] });
    timersEnabled = true;
    const programs = { git: gitPath(), gh: join(world.root, 'gh') };
    fetched = fetchMain(
      repository,
      'refs/remotes/origin/main',
      programs,
      null,
      'github.com',
    ).finally(() => {
      fetchSettled = true;
    });
    await withinRealTime(first, 120_000, 'fetch never connected', realSetTimeout, realClearTimeout);
    assert.equal(fetchSettled, false);
    assert.ok(sockets.size > 0);
    t.mock.timers.tick(35_000);
    await withinRealTime(
      fetched,
      120_000,
      'fetch did not end after timeout',
      realSetTimeout,
      realClearTimeout,
    );
    // The unfinished body traffic kept Git's helper active beyond its 30 s low-speed fallback, so
    // socket close proves the timeout stopped the whole Git process tree.
    await withinRealTime(
      Promise.all(connections),
      120_000,
      'fetch helper kept connection open',
      realSetTimeout,
      realClearTimeout,
    );
    assert.equal(sockets.size, 0);
  } finally {
    // Cleanup always runs before `t.after(removeAll)` so a failure cannot leave a listening server,
    // a running Git tree, mocked timers or a poisoned SystemRoot behind.
    for (const timer of keepAlives) realClearInterval(timer);
    keepAlives.clear();
    for (const socket of sockets) socket.destroy();
    if (fetched !== undefined && !fetchSettled) {
      if (timersEnabled) {
        t.mock.timers.tick(35_000);
        t.mock.timers.tick(5_000);
      }
      await withinRealTime(
        fetched,
        120_000,
        'fetch cleanup',
        realSetTimeout,
        realClearTimeout,
      ).catch(() => {});
    }
    if (timersEnabled) t.mock.timers.reset();
    if (SystemRoot !== undefined) process.env.SystemRoot = SystemRoot;
    else delete process.env.SystemRoot;
    for (const socket of sockets) socket.destroy();
    server.close();
    server.unref();
  }
});

test('a timed-out fetch ends its credential grandchild before returning, and a missing git settles at once', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  // Refusal / error twin: a missing Git program resolves immediately without leaving a timer behind.
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const id = realSetTimeout(...args);
    activeTimers.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) activeTimers.delete(id);
    return realClearTimeout(id);
  }) as typeof clearTimeout;
  try {
    await withinRealTime(
      fetchBranch(
        repository,
        'refs/remotes/origin/main',
        { git: join(world.root, 'missing-git'), gh: undefined },
        null,
        'github.com',
      ),
      120_000,
      'missing git did not settle',
      realSetTimeout,
      realClearTimeout,
    );
    assert.equal(activeTimers.size, 0, 'missing git left an active timer behind');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }

  // Valid timeout counterpart: when the server asks for credentials and the helper blocks,
  // `fetchBranch` waits until the OS stop call and Git have ended the whole descendant tree.
  const helperSockets = new Set<Socket>();
  const helperClosed: Promise<void>[] = [];
  let helperConnected = () => {};
  const helperReady = new Promise<void>((done) => (helperConnected = done));
  const helperSignal = createNetServer((socket) => {
    helperSockets.add(socket);
    socket.resume().on('error', () => {});
    helperClosed.push(
      new Promise((closed) =>
        socket.on('close', () => {
          helperSockets.delete(socket);
          closed();
        }),
      ),
    );
    helperConnected();
  });
  const httpServer = createServer((_request, response) => {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="toy"' }).end();
  });
  let timersEnabled = false;
  let fetchSettled = false;
  let fetched: Promise<boolean> | undefined;
  const pidFile = join(world.root, 'helper.pid');
  try {
    await new Promise<void>((done) => helperSignal.listen(0, '127.0.0.1', done));
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const signalPort = (helperSignal.address() as AddressInfo).port;
    const httpPort = (httpServer.address() as AddressInfo).port;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${httpPort}/toy.git`);
    const worker = put(
      join(world.root, 'hold-helper.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import { connect } from 'node:net';",
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `const socket = connect(${signalPort}, '127.0.0.1');`,
        "socket.on('error', () => {});",
        'setInterval(() => {}, 60_000);',
        '',
      ].join('\n'),
    );
    const slashes = (path: string) => path.replaceAll('\\', '/');
    const gh = put(
      join(world.root, 'gh-hold'),
      `#!/bin/sh\nexec "${slashes(process.execPath)}" "${slashes(worker)}"\n`,
    );
    chmodSync(gh, 0o755);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    timersEnabled = true;
    fetched = fetchBranch(
      repository,
      'refs/remotes/origin/main',
      { git: gitPath(), gh: slashes(gh) },
      null,
      'github.com',
    ).finally(() => {
      fetchSettled = true;
    });
    await withinRealTime(
      helperReady,
      120_000,
      'credential helper never started',
      realSetTimeout,
      realClearTimeout,
    );
    const helperPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(helperPid) && helperPid > 0);
    const helperBirth = process.platform === 'win32' ? readWindowsBirth(helperPid) : null;
    t.mock.timers.tick(35_000);
    await withinRealTime(
      fetched,
      120_000,
      'fetch did not settle after stopping grandchild',
      realSetTimeout,
      realClearTimeout,
    );
    // The grandchild's connection must close promptly, and its PID must disappear once reaped
    // (on Linux a killed grandchild can linger briefly as a zombie until init reaps it).
    await withinRealTime(
      Promise.all(helperClosed),
      120_000,
      'credential grandchild kept connection open',
      realSetTimeout,
      realClearTimeout,
    );
    const deadline = performance.now() + 120_000;
    while (true) {
      if (helperBirth !== null) {
        const status = windowsIdentityStatus(helperPid, helperBirth);
        if (status === 3) break;
        assert.equal(status, 0, `unexpected keeper identity status ${String(status)}`);
      } else {
        try {
          process.kill(helperPid, 0);
        } catch {
          break;
        }
      }
      assert.ok(performance.now() < deadline, 'credential grandchild stayed alive after timeout');
      await new Promise<void>((done) => realSetTimeout(done, 20).unref());
    }
  } finally {
    for (const socket of helperSockets) socket.destroy();
    if (fetched !== undefined && !fetchSettled) {
      if (timersEnabled) {
        t.mock.timers.tick(35_000);
        t.mock.timers.tick(5_000);
      }
      await withinRealTime(
        fetched,
        120_000,
        'fetch cleanup',
        realSetTimeout,
        realClearTimeout,
      ).catch(() => {});
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already ended.
        }
      }
    }
    if (timersEnabled) t.mock.timers.reset();
    for (const socket of helperSockets) socket.destroy();
    helperSignal.close();
    helperSignal.unref();
    httpServer.closeAllConnections();
    httpServer.close();
    httpServer.unref();
  }
});

test('a timed-out fetch continues a standalone top-level await process cleanly', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const sockets = new Set<Socket>();
  const closedAll: Promise<void>[] = [];
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.resume().on('error', () => {});
    closedAll.push(
      new Promise((closed) =>
        socket.on('close', () => {
          sockets.delete(socket);
          closed();
        }),
      ),
    );
  });
  let runner: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
    // Run `fetchBranch` in its own Node process with top-level await and no server or extra timer,
    // matching `main.ts`: keeping the bounded grace timer referenced prevents exit code 13.
    const collectionUrl = new URL('../src/collection.ts', import.meta.url).href;
    const entry = put(
      join(world.root, 'standalone-fetch.mjs'),
      [
        `import { fetchBranch } from ${JSON.stringify(collectionUrl)};`,
        `await fetchBranch(${JSON.stringify(repository)}, 'refs/remotes/origin/main', { git: ${JSON.stringify(gitPath())}, gh: undefined, timeoutMs: 1500 }, null, 'github.com');`,
        "console.log('CONTINUED');",
        '',
      ].join('\n'),
    );
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [entry], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    runner = child;
    child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
      },
    );
    const { code, signal } = await withinRealTime(
      exited,
      20_000,
      'standalone fetch process did not exit',
      globalThis.setTimeout,
      globalThis.clearTimeout,
    );
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), 'CONTINUED');
    await withinRealTime(
      Promise.all(closedAll),
      5_000,
      'standalone fetch left connection open',
      globalThis.setTimeout,
      globalThis.clearTimeout,
    );
  } finally {
    if (runner !== undefined && runner.exitCode === null && runner.signalCode === null) {
      try {
        runner.kill('SIGKILL');
      } catch {
        // Already ended.
      }
    }
    for (const socket of sockets) socket.destroy();
    server.close();
    server.unref();
  }
});

function makeNonGithubRepo(t: TestContext, originUrl: string) {
  const world = makeWorld(t);
  const bare = join(world.root, 'remote.git');
  const repo = join(world.root, 'repo');
  const obsRoot = join(world.root, 'obs');
  mkdirSync(obsRoot, { recursive: true });
  git(world.root, null, 'init', '--bare', '--quiet', '--initial-branch', 'main', bare);
  git(world.root, null, 'init', '--quiet', '--initial-branch', 'main', repo);
  put(
    join(repo, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: { adapter: 'node' },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  );
  git(repo, '2030-01-01T00:00:00Z', 'add', '--', 'temrax.config.json');
  git(repo, '2030-01-01T00:00:00Z', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Initial setup');
  const base = git(repo, null, 'rev-parse', 'HEAD');
  git(repo, null, 'push', '--quiet', bare, `${base}:refs/heads/main`);
  git(repo, null, 'update-ref', 'refs/remotes/origin/main', base);
  git(repo, null, 'remote', 'add', 'origin', originUrl);
  return { world, bare, repo, obsRoot, base };
}

test('observe --fetch outside GitHub fetches origin main over HTTPS and SSH without gh, and keeps explicit GitHub and credential refusals', async (t) => {
  for (const [label, originUrl, expectedProto, hostName, port, repoPath] of [
    [
      'standard-port HTTPS',
      'https://gitlab.example/team/app.git',
      'https',
      'gitlab.example',
      null,
      'team/app',
    ],
    [
      'custom-port HTTPS',
      'https://gitea.example:3443/stranger/app.git',
      'https',
      'gitea.example',
      '3443',
      'stranger/app',
    ],
    [
      'SSH',
      'ssh://git@gitea.example:2222/stranger/app.git',
      'ssh',
      'gitea.example',
      '2222',
      'stranger/app',
    ],
  ] as const) {
    const { world, bare, repo, obsRoot, base } = makeNonGithubRepo(t, originUrl);
    git(repo, null, 'checkout', '--quiet', '-b', 'feat/change');
    const delivered = commit(repo, '2030-01-02T00:00:00Z', 'change.txt', 'Add change');
    const tree = git(repo, null, 'rev-parse', `${delivered}^{tree}`);
    // Advance remote main without updating local refs/remotes/origin/main yet.
    git(repo, null, 'push', '--quiet', bare, `${delivered}:refs/heads/main`);
    assert.equal(git(repo, null, 'rev-parse', 'refs/remotes/origin/main'), base);
    // Record a v2 direct gate-decision for this delivery.
    const decision = canonicalGovernanceText({
      schemaVersion: 2,
      kind: 'gate-decision',
      decision: 'merge',
      effectLevel: 'required',
      subject: {
        host: hostName,
        port,
        path: repoPath,
        target: 'main',
        base,
        head: delivered,
        tree,
      },
      inputs: { verify: digest('a') },
    });
    storeFast(repo, 'decisions', [decision], '2030-01-02T00:00:05Z');

    let calls = 0;
    const bridge = (): GitPushRunner => ({
      async run(invocation) {
        calls += 1;
        assert.equal(invocation.env.GIT_ALLOW_PROTOCOL, expectedProto, label);
        assert.equal(invocation.env.GIT_TERMINAL_PROMPT, '0', label);
        assert.ok(invocation.args.includes(`protocol.${expectedProto}.allow=always`), label);
        assert.ok(invocation.args.includes('credential.interactive=never'), label);
        if (expectedProto === 'ssh') {
          assert.ok(
            invocation.args.some(
              (arg) => arg.startsWith('core.sshCommand=') && arg.includes('BatchMode=yes'),
            ),
            label,
          );
        }
        const mappedArgs = invocation.args.map((arg) =>
          arg.endsWith(`=${originUrl}`)
            ? `${arg.slice(0, arg.indexOf('=') + 1)}${bare}`
            : arg === `protocol.${expectedProto}.allow=always`
              ? 'protocol.file.allow=always'
              : arg,
        );
        return runRealGit(
          gitPath(),
          mappedArgs,
          invocation.cwd,
          { ...invocation.env, GIT_ALLOW_PROTOCOL: 'file' },
          invocation.timeoutMs,
        );
      },
    });
    const host = {
      ...world.host,
      github: () => assert.fail(`${label}: non-GitHub observe --fetch must never invoke gh`),
      gitPush: bridge,
    };

    const exit = await run(
      [
        'observe',
        '--repository',
        repo,
        '--root',
        obsRoot,
        '--fetch',
        '--verify-results',
        join(world.root, 'empty-results'),
      ].filter((_, i, arr) => i < 6 || (mkdirSync(arr[7]!, { recursive: true }), true)),
      host,
    );
    assert.equal(exit, EXIT.passed, `${label}: ${world.lines.at(-1)}`);
    const line = JSON.parse(world.lines.at(-1)!);
    assert.equal(calls, 1, label);
    assert.equal(git(repo, null, 'rev-parse', 'refs/remotes/origin/main'), delivered, label);
    assert.equal(line.deliveries, 1, label);
    assert.equal(line.origin.host, hostName, label);
    assert.doesNotMatch(world.output.stderr, /Could not fetch/u, label);
  }

  // Fallback twin: when non-GitHub --fetch cannot reach the remote, observe still succeeds locally
  // and prints the two commands that work.
  const offline = makeNonGithubRepo(t, 'https://gitlab.example/team/offline.git');
  const emptyResults = join(offline.world.root, 'empty-results');
  mkdirSync(emptyResults, { recursive: true });
  const failingRunner = (): GitPushRunner => ({
    async run() {
      return { exit: 128, stdout: '', stderr: 'fatal: unable to access' };
    },
  });
  const offlineExit = await run(
    [
      'observe',
      '--repository',
      offline.repo,
      '--root',
      offline.obsRoot,
      '--fetch',
      '--verify-results',
      emptyResults,
    ],
    {
      ...offline.world.host,
      github: () => assert.fail('must not invoke gh'),
      gitPush: failingRunner,
    },
  );
  assert.equal(offlineExit, EXIT.passed);
  assert.match(offline.world.output.stderr, /Could not fetch main from gitlab\.example\./u);
  assert.match(offline.world.output.stderr, /git fetch origin/u);
  assert.match(offline.world.output.stderr, /temrax observe/u);

  // Fallback twin 2: when no tracking ref exists yet and --fetch fails offline, keep the
  // repository_unreadable refusal AND include the two working commands once without duplication.
  const noRefWorld = makeWorld(t);
  const noRefRepo = join(noRefWorld.root, 'no-ref-repo');
  const noRefObs = join(noRefWorld.root, 'no-ref-obs');
  const noRefResults = join(noRefWorld.root, 'no-ref-results');
  mkdirSync(noRefRepo, { recursive: true });
  mkdirSync(noRefObs, { recursive: true });
  mkdirSync(noRefResults, { recursive: true });
  git(noRefRepo, null, 'init', '--quiet', '--initial-branch', 'main');
  put(
    join(noRefRepo, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'node' } },
      mergeGovernance: { gate: { effectLevel: 'required' } },
    }),
  );
  git(noRefRepo, '2030-01-01T00:00:00Z', 'add', '--', 'temrax.config.json');
  git(noRefRepo, '2030-01-01T00:00:00Z', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Init');
  git(noRefRepo, null, 'remote', 'add', 'origin', 'https://gitlab.example/team/no-ref.git');
  const noRefExit = await run(
    [
      'observe',
      '--repository',
      noRefRepo,
      '--root',
      noRefObs,
      '--fetch',
      '--verify-results',
      noRefResults,
    ],
    {
      ...noRefWorld.host,
      github: () => assert.fail('must not invoke gh'),
      gitPush: failingRunner,
    },
  );
  assert.equal(noRefExit, EXIT.refused);
  const noRefLine = JSON.parse(noRefWorld.lines.at(-1)!);
  assert.equal(noRefLine.refusal, 'repository_unreadable');
  assert.match(noRefLine.message, /Could not fetch main from gitlab\.example\./u);
  assert.match(noRefLine.message, /git fetch origin/u);
  assert.match(noRefLine.message, /temrax observe/u);
  assert.equal(noRefLine.message.match(/git fetch origin/gu)?.length, 1);
  assert.equal(noRefWorld.output.stderr, '');

  // Refusal twin 1: untrusted repo .git/config refuses fetchGitHostMain without touching transport.
  git(offline.repo, null, 'config', 'core.sshCommand', 'evil');
  const blockedByConfig = await fetchGitHostMain(
    {
      environment: offline.world.host.environment,
      gitPush: () => assert.fail('untrusted config must not invoke transport'),
    },
    offline.repo,
    'refs/remotes/origin/main',
    gitPath(),
    {
      url: 'https://gitlab.example/team/offline.git',
      protocol: 'https',
      host: 'gitlab.example',
      port: null,
      path: 'team/offline',
      displayHost: 'gitlab.example',
    },
  );
  assert.equal(blockedByConfig, false);
  git(offline.repo, null, 'config', '--unset', 'core.sshCommand');

  // Refusal twin 2: explicit --github-repository on a non-GitHub origin still refuses github_host_mismatch.
  const explicitExit = await run(
    [
      'observe',
      '--repository',
      offline.repo,
      '--root',
      offline.obsRoot,
      '--fetch',
      '--github-repository',
      'team/offline',
    ],
    offline.world.host,
  );
  assert.equal(explicitExit, EXIT.refused);
  assert.equal(JSON.parse(offline.world.lines.at(-1)!).refusal, 'github_host_mismatch');

  // Refusal twin 3: embedded password in non-GitHub origin refuses without echoing credentials.
  const secretOrigin = [
    'https://',
    ['alice', 'secret-token'].join(':'),
    '@gitlab.example/t/a.git',
  ].join('');
  git(offline.repo, null, 'remote', 'set-url', 'origin', secretOrigin);
  const credExit = await run(
    ['observe', '--repository', offline.repo, '--root', offline.obsRoot, '--fetch'],
    offline.world.host,
  );
  assert.equal(credExit, EXIT.refused);
  assert.equal(JSON.parse(offline.world.lines.at(-1)!).refusal, 'checkout_refused');
  assert.doesNotMatch(offline.world.lines.at(-1)!, /secret-token/u);
});

test('non-GitHub project delivered with Temrax 1.2.0 explains why old deliveries are uncounted and counts the first new delivery', async (t) => {
  const { world, bare, repo, obsRoot, base } = makeNonGithubRepo(
    t,
    'https://gitea.example:3443/stranger/upgraded.git',
  );
  const verifyDir = join(world.root, 'verify-results');
  const emptyVerifyDir = join(world.root, 'empty-verify');
  mkdirSync(verifyDir, { recursive: true });
  mkdirSync(emptyVerifyDir, { recursive: true });

  // Twin A: fresh non-GitHub repo with zero deliveries still asks to run git fetch after a delivery.
  const freshExit = await run(
    ['observe', '--repository', repo, '--root', obsRoot, '--verify-results', verifyDir],
    world.host,
  );
  assert.equal(freshExit, EXIT.passed);
  assert.equal(JSON.parse(world.lines.at(-1)!).deliveries, 0);
  assert.match(
    world.output.stderr,
    /No merged change was found on the main line of this project\. After a delivery, run `git fetch` first\./u,
  );

  // Twin B: simulate a Temrax 1.2.0 delivery (commit pushed to origin/main + passed verify-result + plan-scaffold in approvals, NO v2 gate-decision).
  git(repo, null, 'checkout', '--quiet', '-b', 'feat/from-120');
  const commit120 = commit(repo, '2030-01-02T00:00:00Z', 'from120.txt', 'Delivered with 1.2.0');
  const tree120 = git(repo, null, 'rev-parse', `${commit120}^{tree}`);
  git(repo, null, 'push', '--quiet', bare, `${commit120}:refs/heads/main`);
  git(repo, null, 'update-ref', 'refs/remotes/origin/main', commit120);

  put(
    join(verifyDir, 'run-120', 'verify-result.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'verify-result',
      run: digest('1'),
      mode: 'required',
      verdict: 'passed',
      reason: null,
      gateValid: true,
      candidate: commit120,
      tree: tree120,
      base,
      timing: { startedAt: '2030-01-02T00:00:01Z', endedAt: '2030-01-02T00:00:02Z' },
      counts: { obligations: 1, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 0, cases: 1 },
      plan: { basePlan: digest('2'), scaffold: digest('3'), approval: digest('3'), bound: true },
    }),
  );

  const beforeStderr1 = world.output.stderr.length;
  const after120Exit = await run(
    ['observe', '--repository', repo, '--root', obsRoot, '--verify-results', verifyDir],
    world.host,
  );
  assert.equal(after120Exit, EXIT.passed);
  assert.equal(JSON.parse(world.lines.at(-1)!).deliveries, 0);
  assert.match(
    world.output.stderr.slice(beforeStderr1),
    /Deliveries made with Temrax 1\.2 outside GitHub cannot be counted\. Your first delivery with this version will be counted\./u,
  );
  assert.doesNotMatch(world.output.stderr.slice(beforeStderr1), /run `git fetch` first/u);

  // Twin C: even without verify-results on disk, a stored 1.2.0 plan-scaffold in refs/temrax/approvals on origin/main gives the honest reason.
  const scaffold = canonicalJson({
    schemaVersion: 1,
    kind: 'plan-scaffold',
    binding: {
      head: commit120,
      tree: tree120,
      base,
      package: 'V1.295',
      basePlan: digest('2'),
      profile: digest('4'),
      contract: digest('5'),
    },
    groups: [{ group: 'node', members: ['src/calc.mjs'], fixed: false, steps: [digest('7')] }],
    inventory: {
      total: 1,
      kinds: [{ testKind: 'unit', cases: 1 }],
      groups: [{ group: 'node', cases: 1 }],
    },
  });
  storeFast(repo, 'approvals', [scaffold], '2030-01-02T00:00:01Z');
  const beforeStderr2 = world.output.stderr.length;
  const fallbackExit = await run(
    ['observe', '--repository', repo, '--root', obsRoot, '--verify-results', emptyVerifyDir],
    world.host,
  );
  assert.equal(fallbackExit, EXIT.passed);
  assert.match(
    world.output.stderr.slice(beforeStderr2),
    /Deliveries made with Temrax 1\.2 outside GitHub cannot be counted\./u,
  );

  // Twin D: a failed/red verify result on a hand-pushed commit does NOT trigger the 1.2.0 message.
  const redRepo = makeNonGithubRepo(t, 'https://gitea.example:3443/stranger/red-only.git');
  const redVerifyDir = join(redRepo.world.root, 'red-verify');
  mkdirSync(redVerifyDir, { recursive: true });
  git(redRepo.repo, null, 'checkout', '--quiet', '-b', 'feat/red');
  const redCommit = commit(redRepo.repo, '2030-01-02T00:00:00Z', 'red.txt', 'Red hand push');
  const redTree = git(redRepo.repo, null, 'rev-parse', `${redCommit}^{tree}`);
  git(redRepo.repo, null, 'update-ref', 'refs/remotes/origin/main', redCommit);
  put(
    join(redVerifyDir, 'run-red', 'verify-result.json'),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'verify-result',
      run: digest('6'),
      mode: 'required',
      verdict: 'failed',
      reason: 'red_evidence',
      gateValid: false,
      candidate: redCommit,
      tree: redTree,
      base: redRepo.base,
      timing: { startedAt: '2030-01-02T00:00:01Z', endedAt: '2030-01-02T00:00:02Z' },
      counts: { obligations: 1, fresh: 1, reused: 0, passed: 0, failed: 1, blocked: 0, cases: 1 },
      plan: { basePlan: digest('2'), scaffold: digest('3'), approval: digest('3'), bound: true },
    }),
  );
  const redExit = await run(
    [
      'observe',
      '--repository',
      redRepo.repo,
      '--root',
      redRepo.obsRoot,
      '--verify-results',
      redVerifyDir,
    ],
    redRepo.world.host,
  );
  assert.equal(redExit, EXIT.passed);
  assert.doesNotMatch(redRepo.world.output.stderr, /Temrax 1\.2/u);

  // Twin E: first delivery with the new version (v2 gate-decision recorded) IS counted as deliveries: 1.
  git(repo, null, 'checkout', '--quiet', '-b', 'feat/from-new', commit120);
  const commitNew = commit(repo, '2030-01-03T00:00:00Z', 'fromnew.txt', 'Delivered with new');
  const treeNew = git(repo, null, 'rev-parse', `${commitNew}^{tree}`);
  git(repo, null, 'push', '--quiet', bare, `${commitNew}:refs/heads/main`);
  git(repo, null, 'update-ref', 'refs/remotes/origin/main', commitNew);
  storeFast(
    repo,
    'decisions',
    [
      canonicalGovernanceText({
        schemaVersion: 2,
        kind: 'gate-decision',
        decision: 'merge',
        effectLevel: 'required',
        subject: {
          host: 'gitea.example',
          port: '3443',
          path: 'stranger/upgraded',
          target: 'main',
          base: commit120,
          head: commitNew,
          tree: treeNew,
        },
        inputs: { verify: digest('b') },
      }),
    ],
    '2030-01-03T00:00:05Z',
  );
  const beforeStderr3 = world.output.stderr.length;
  const afterNewExit = await run(
    ['observe', '--repository', repo, '--root', obsRoot, '--verify-results', verifyDir],
    world.host,
  );
  assert.equal(afterNewExit, EXIT.passed);
  assert.equal(JSON.parse(world.lines.at(-1)!).deliveries, 1);
  assert.doesNotMatch(world.output.stderr.slice(beforeStderr3), /Temrax 1\.2/u);
});
