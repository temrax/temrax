// Collection fetch rules, Codex/Antigravity/helper attribution and UI page figures in `temrax observe`.
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { ROUTED_WORKER } from '@temrax/telemetry';
import { run } from '../src/cli.ts';
import { fetchBranch, fetchMain, startCollection } from '../src/collection.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { PROJECT_FILE, projectIdentity } from '../src/project-identity.ts';
import { markCaller } from '../src/session-mark.ts';
import { accountHome } from './support/account-home.ts';
import {
  changes,
  commit,
  GITHUB,
  OUTPUT,
  pageOf,
  priceOf,
  project,
  PULL,
  put,
  sessionElsewhere,
  typed,
} from './support/observe-outcome.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { gitPath, MODEL } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';

test('the collection after a delivery fetches the landing, and a missing origin changes nothing', async (t) => {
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
  const collected = async () => {
    assert.equal(await run(command, { ...world.host, github }), EXIT.passed);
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
  const fetched = () => fetchBranch(repository, main, programs, null);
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
  // As a proxy it notes the host that is asked over HTTPS, and lets nobody through.
  const proxied: (string | undefined)[] = [];
  server.on('connect', ({ url }, socket) => {
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  t.after(() => server.close());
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
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo');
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
  // An origin on GitHub is read over HTTPS, also when its address is one for SSH. A section for
  // that very address passes the check and leads nowhere else.
  for (const [key, value] of [
    ['url', origin],
    ['uploadpack', ask],
  ])
    git(repository, null, 'config', `remote.${GITHUB}toy-org/toy-repo.git.${key}`, value!);
  git(repository, null, 'remote', 'set-url', 'origin', 'git@github.com:toy-org/toy-repo.git');
  process.env.HTTPS_PROXY = address;
  t.after(() => delete process.env.HTTPS_PROXY);
  assert.equal(await collected(), 0);
  delete process.env.HTTPS_PROXY;
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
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
  // Its hooks stay out as well, and so does the program that a remote names for a folder.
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
  t.after(() => delete process.env.GIT_DIR);
  assert.equal(await collected(), 2);
  // The settings of an ordinary project do not keep it from the fetch. Two of them clean up during a
  // fetch by hand; here the branch that the remote no longer has and the user's own tag stay.
  const noHooks = `core.hooksPath=${join(world.root, 'none')}`;
  git(repository, null, '-c', noHooks, 'update-ref', main, known);
  for (const [key, value] of HARMLESS) git(repository, null, 'config', key, value);
  await fetchMain(repository, main, programs, null);
  assert.equal(git(repository, null, 'rev-parse', main), later);
  delete process.env.GIT_DIR;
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

test("an advisor's and a helper's cost belongs to the change, and a later reading adds facts once", async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  const now = () => new Date('2030-01-02T03:00:11Z');
  await markCaller({ ...world.host, environment, now }, [
    ...['verify', 'run', '--repository', worktree],
  ]);
  const unit = 100_000;
  const answers = { '02:50': unit, '02:52': 2 * unit, '02:54': 4 * unit };
  const file = sessionElsewhere(world, answers);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  // The second answer is a helper's. The third asked the advisor, whose answer costs as much.
  const helped = { ...JSON.parse(lines[3]!), isSidechain: true, agentId: 'example-agent' };
  const advised = JSON.parse(lines[5]!);
  const [own] = advised.message.usage.iterations;
  advised.message.usage.iterations = [own, { ...own, type: 'advisor_message', model: MODEL }];
  const text = [...lines.slice(0, 3), JSON.stringify(helped), lines[4], JSON.stringify(advised)];
  writeFileSync(file, text.join('\n') + '\n');

  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(store, line.reportJson), 'utf8'),
    );
    const [delivery] = report.deliveries;
    return { line, delivery: delivery!, report };
  };
  const first = await observe();
  assert.equal(
    Number(first.delivery.costByPart.worker?.maxUsd),
    ((1 + 2 + 4 + 4) * unit * 0.5) / 1e6,
  );
  assert.deepEqual(
    first.delivery.process.roles?.map(({ role }) => role),
    ['advisor', 'author', 'helper'],
  );
  // The file now says how each answer was paid, as a newer client writes it.
  const route = { type: 'api-request-route', provider: 'anthropic', credential: 'login' };
  const paid = JSON.stringify({ ...route, sessionId: SESSION_CANARY });
  writeFileSync(file, [paid, ...text].join('\n') + '\n');
  const second = await observe();
  assert.equal(second.line.appended, 4);
  assert.deepEqual(second.delivery, first.delivery);
  assert.deepEqual(second.report.gaps, first.report.gaps);
  assert.equal((await observe()).line.appended, 0);
});

test('a Codex helper works for the change of the thread that started it', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [caller, helper, foreign, reviewer] = [1, 2, 3, 4].map(
    (digit) => `01a2c3d4-0000-7000-8000-00000000000${digit}`,
  );
  const environment = { ...world.host.environment, CODEX_THREAD_ID: caller };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // The threads worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const keep = (thread: string, parent: string | null, task?: string) => {
    const [meta, ...lines] = structuredClone(rollout);
    Object.assign(meta.payload, { id: thread, session_id: thread, cwd: world.root });
    if (task) {
      const source = { subagent: { other: task } };
      Object.assign(meta.payload, { parent_thread_id: parent, source });
    } else if (parent !== null)
      meta.payload.source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
    const text = [meta, ...lines].map((line) => JSON.stringify(line)).join('\n');
    put(
      join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
      text.replaceAll('example-model-b', MODEL).replaceAll('02T04:00', '02T02:00') + '\n',
    );
  };
  keep(caller!, null);
  keep(helper!, caller!);
  // A helper of a thread that did not work here is not read at all.
  keep(foreign!, foreign!.replace('3', '9'));
  // The client's own reviewer names the thread that it judges in another place.
  keep(reviewer!, caller!, 'guardian');
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(join(store, line.reportJson), 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [
      ['author', 'codex'],
      ['helper', 'codex'],
    ],
  );
  assert.equal(report.figures.unattributed.valued, 0);
  const read = report.run!.sources.find(({ adapter }) => adapter === 'codex-rollout');
  assert.equal(read?.read, 3);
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
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null);
  assert.ok(!existsSync(ran));
});

test('a mark counts for its own project only, not for a fork with the same commit', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const origin = (owner: string) => `https://github.com/${owner}/toy-repo.git`;
  git(repository, null, 'remote', 'add', 'origin', origin('toy-org'));
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  const clone = (name: string, owner: string) => {
    const folder = join(world.root, name);
    git(world.root, null, 'clone', '--quiet', repository, folder);
    git(folder, null, 'checkout', '--quiet', '--detach', head);
    git(folder, null, 'remote', 'set-url', 'origin', origin(owner));
    return folder;
  };
  const mark = (folder: string, at: string, session = SESSION_CANARY) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session };
    const command = ['verify', 'run', '--repository', folder];
    return markCaller({ ...world.host, environment, now: () => new Date(at) }, command);
  };
  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(store, line.reportJson), 'utf8'),
    );
    const source = report.run!.sources.find(({ adapter }) => adapter === 'claude-transcript');
    return [source?.read, report.deliveries[0]!.costByPart.worker!.valued];
  };
  sessionElsewhere(world, { '02:50': 100_000, '02:54': 100_000 });
  const fork = clone('fork', 'another-org');
  await mark(fork, '2030-01-02T02:52:00Z');
  assert.deepEqual(await observe(), [0, 0]);
  // Another one began in the change's own folder and counts for it, until its only mark says that
  // it worked for the fork.
  const visitor = '1f2e3d4c-0000-4000-8000-00000000000f';
  sessionElsewhere(world, { '02:59': 100_000 }, visitor, realpathSync.native(worktree));
  assert.deepEqual(await observe(), [1, 1]);
  await mark(fork, '2030-01-02T02:59:30Z', visitor);
  assert.deepEqual(await observe(), [1, 0]);
  // Another clone of the same repository is the same project. The work before the fork's mark stays out.
  await mark(clone('second', 'Toy-Org'), '2030-01-02T02:56:00Z');
  assert.deepEqual(await observe(), [2, 1]);
});

test('a fetch that gets no answer ends with every program it started', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const connections: Promise<unknown>[] = [];
  let connected = () => {};
  const first = new Promise<void>((done) => (connected = done));
  const server = createNetServer((socket) => {
    socket.resume().on('error', () => {});
    connections.push(new Promise((closed) => socket.on('close', closed)));
    connected();
  });
  t.after(() => server.close());
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
  // A foreign folder that looks like Windows. Its program would leave Git alone.
  const system = join(world.root, 'foreign', 'System32');
  mkdirSync(system, { recursive: true });
  const { SystemRoot } = process.env;
  if (SystemRoot !== undefined) {
    copyFileSync(join(SystemRoot, 'System32', 'where.exe'), join(system, 'taskkill.exe'));
    process.env.SystemRoot = dirname(system);
    t.after(() => (process.env.SystemRoot = SystemRoot));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const programs = { git: gitPath(), gh: join(world.root, 'gh') };
  const fetched = fetchMain(repository, 'refs/remotes/origin/main', programs, null);
  await first;
  const began = performance.now();
  t.mock.timers.tick(35_000);
  await fetched;
  // Git's helper held the connection. By itself it would give up after 30 silent seconds.
  await Promise.all(connections);
  assert.ok(performance.now() - began < 20_000);
});

test('a Codex session that began elsewhere counts for the change of its mark', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const thread = '01a2c3d4-0000-7000-8000-000000000001';
  const environment = { ...world.host.environment, CODEX_THREAD_ID: thread };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // It worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .replaceAll('example-thread-1', thread)
    .replaceAll('"/work/example-project"', JSON.stringify(world.root))
    .replaceAll('example-model-b', 'gpt-6.1-sol')
    .replaceAll('02T04:00', '02T02:00');
  put(
    join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
    rollout,
  );
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(join(store, line.reportJson), 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [['author', 'codex']],
  );
  // 2,500 tokens in, 1,800 of them cached, and 90 out, at 2, 0.10 and 10 USD per million.
  const listed = (700 * 2 + 1800 * 0.1 + 90 * 10) / 1e6;
  assert.equal(Number(delivery!.costByPart.worker!.maxUsd).toFixed(6), listed.toFixed(6));
  assert.equal(report.figures.unattributed.valued, 0);
});

test('a marked Antigravity conversation counts for its change, one of a routed worker only once', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [author, worker, unmarked] = [1, 2, 3].map(
    (digit) => `0a1b2c3d-0000-4000-8000-00000000000${digit}`,
  );
  const now = () => new Date('2030-01-02T02:00:20Z');
  const marks = () => readdirSync(placesOf(world.home).sessionMarks).length;
  for (const [conversation, routed] of [
    [author, {}],
    [worker, { [ROUTED_WORKER]: '1' }],
  ] as const) {
    const named = { ANTIGRAVITY_CONVERSATION_ID: conversation, ...routed };
    const environment = { ...world.host.environment, ...named };
    await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
    // The routed worker leaves none.
    assert.equal(marks(), 1);
  }
  const answer = {
    ...{ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' },
    ...{ created_at: '2030-01-02T02:00:10Z', model: 'gemini-4-neon-high' },
    ...{ input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000 },
  };
  for (const [conversation, client] of [
    [author, 'antigravity'],
    [worker, 'antigravity-cli'],
    [unmarked, 'antigravity-cli'],
  ])
    put(
      join(
        ...[world.home, '.gemini', client!, 'brain', conversation!],
        ...['.system_generated', 'logs', 'transcript.jsonl'],
      ),
      JSON.stringify(answer) + '\n',
    );
  // The worker's own result counts its conversation, also when the call names its folder: 5,000
  // tokens in and 750 out.
  const work = JSON.parse(
    readFileSync(new URL('../../schema/test/fixtures/v2/work.json', import.meta.url), 'utf8'),
  );
  Object.assign(work, { job: '0a1b2c3d-0000-4000-8000-000000000009', conversation: worker });
  Object.assign(work.attempts[0], { model: 'gemini-4-carbon', apiEquivalentCostUsd: 0.035 });
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  Object.assign(work.binding, {
    delivery: String(PULL),
    base: git(worktree, null, 'rev-parse', 'HEAD~2'),
    head,
  });
  const job = join(placesOf(world.home).routerResults, work.job);
  put(join(job, 'result.json'), JSON.stringify(work));
  put(join(job, PROJECT_FILE), JSON.stringify(await projectIdentity(process.platform, repository)));

  const named = join(world.home, '.gemini', 'antigravity-cli', 'brain', worker!);
  const option = ['--antigravity-conversation', named];
  const { line } = await typed(t, world, repository, {}, option);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(join(store, line.reportJson), 'utf8'));
  const [delivery] = report.deliveries;
  const run = { client: 'antigravity', model: 'gemini-4-neon', effort: 'high' };
  assert.deepEqual(
    delivery?.process.roles?.filter(({ client }) => client === 'antigravity'),
    [{ role: 'author', ...run }],
  );
  // 100,000 tokens in at 3 USD and 10,000 out at 15 USD per million, and what the worker's job
  // recorded. Whether the input was written to a cache (3.75 USD) is not known.
  const { maxUsd, valued } = delivery!.costByPart.worker!;
  assert.equal(valued, 2);
  assert.equal(Number(maxUsd).toFixed(3), (0.375 + 0.15 + 0.035).toFixed(3));
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(
    report.run!.sources.find(({ adapter }) => adapter === 'antigravity-transcript')?.read,
    2,
  );
});

test('the page says that nobody implemented a change only when its files are those of a plan', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { mark, squash } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`;
  const name = async (minute: string, folder: string, architect: string, pull: number) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: architect };
    const now = () => new Date(`2030-01-02T${minute}:30Z`);
    const words = ['--role', 'architect', '--pull-request', String(pull)];
    const argv = ['observe', 'session', '--repository', folder, ...words];
    assert.equal(await run(argv, { ...world.host, environment, now }), EXIT.passed);
  };
  const draft = (branch: string, minute: string, file: string) => {
    const folder = join(world.root, branch);
    const from = 'refs/remotes/origin/main';
    git(repository, at(minute), 'worktree', 'add', '--quiet', '-b', branch, folder, from);
    commit(folder, at(minute), file, `Begin ${branch}`);
    return folder;
  };
  // Each architect names its change, runs a command on it and sees it land.
  const plan = draft('plan', '10:00', 'docs/plan/PLAN.md');
  await name('10:01', plan, session(1), 21);
  await mark(plan, '10:03', session(1));
  squash(plan, at('10:05'), 21);
  // Somebody whom nothing ties to the change builds on the plan, after the architect's last command.
  const built = draft('built', '10:10', 'docs/plan/M1.md');
  await name('10:11', built, session(2), 22);
  await mark(built, '10:12', session(2));
  commit(built, at('10:13'), 'built.txt', 'Build it');
  squash(built, at('10:15'), 22);
  // The architect only delivers what such an implementer wrote.
  const code = draft('code', '10:20', 'code.txt');
  await name('10:23', code, session(3), 23);
  await mark(code, '10:24', session(3));
  squash(code, at('10:25'), 23);
  sessionElsewhere(world, { '10:02': OUTPUT }, session(1));
  sessionElsewhere(world, { '10:11': OUTPUT }, session(2));
  sessionElsewhere(world, { '10:22': OUTPUT }, session(3));

  const { outcomes } = await pageOf(world, repository);
  const seen = outcomes
    .filter(({ work }) => work.some(({ role }) => role === 'architect'))
    .map(({ id, implementer, complete }) => [id, implementer, complete]);
  assert.deepEqual(
    new Map(seen.map(([id, ...rest]) => [id, rest])),
    new Map([
      ['21', ['unused', true]],
      ['22', [null, false]],
      ['23', [null, false]],
    ]),
  );
});

test('an answer of the reviewer of Codex that no file of it holds keeps the change incomplete', async (t) => {
  for (const held of ['toy-response', 'toy-other']) {
    const { world, repository, worktree } = project(t, 'tests', false);
    const [caller, reviewer] = [1, 2].map((digit) => `01a2c3d4-0000-7000-8000-00000000001${digit}`);
    const environment = { ...world.host.environment, CODEX_THREAD_ID: caller! };
    const now = () => new Date('2030-01-02T02:00:20Z');
    await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
    const [meta, ...lines] = readFileSync(
      new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
      'utf8',
    )
      .replaceAll('example-model-b', 'gpt-6.1-sol')
      .replaceAll('02T04:00', '02T02:00')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const last = lines.findLastIndex(({ payload }) => payload?.type === 'token_count');
    const { timestamp } = lines[last];
    const keep = (thread: string, fields: object, extra: object) => {
      const first = structuredClone(meta);
      Object.assign(first.payload, { id: thread, session_id: thread, cwd: world.root }, fields);
      const all = [first, ...lines.toSpliced(last, 0, { timestamp, ...extra })];
      put(
        join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
        all.map((line) => JSON.stringify(line)).join('\n') + '\n',
      );
    };
    keep(
      caller!,
      {},
      {
        type: 'event_msg',
        payload: {
          ...{ type: 'raw_response_completed', response_id: 'toy-response', usage_metadata: null },
          guardian: { parent_turn_id: 'toy', model: MODEL, incomplete_error: false },
          token_usage: null,
        },
      },
    );
    const source = { subagent: { other: 'guardian' } };
    keep(
      reviewer!,
      { parent_thread_id: caller, source },
      {
        type: 'token_usage_record',
        payload: { response_id: held },
      },
    );
    const [outcome] = (await pageOf(world, repository)).outcomes;
    const roles = outcome!.work.map(({ role }) => role);
    assert.deepEqual(roles.sort(), ['helper', 'implementer']);
    const lost = held === 'toy-response' ? undefined : 1;
    assert.equal(outcome!.missing['usage/invalid_record'], lost);
    assert.equal(outcome!.complete, lost === undefined);
  }
});

test('the page counts no time in which a conversation of Antigravity stood still', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const conversation = '0a1b2c3d-0000-4000-8000-000000000011';
  const environment = { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: conversation };
  const now = () => new Date('2030-01-02T02:51:00Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  const answer = {
    ...{ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
    ...{ input_tokens: 10, cache_read_tokens: 0, output_tokens: 1 },
  };
  const calls = { tool_calls: [{ name: 'run_command', args: {} }] };
  const steps = [
    ['02:00:00', { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' }],
    ['02:00:05', { ...answer, ...calls }],
    // A step without a time takes nothing from the turn it stands in.
    [null, { source: 'MODEL', type: 'GENERIC', status: 'DONE' }],
    ['02:00:20', { ...answer, status: 'CANCELED' }],
    // Somebody opens the conversation again.
    ['02:50:00', { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' }],
    ['02:50:30', answer],
  ] as const;
  put(
    join(
      ...[world.home, '.gemini', 'antigravity', 'brain', conversation],
      ...['.system_generated', 'logs', 'transcript.jsonl'],
    ),
    steps
      .map(([time, step], step_index) =>
        JSON.stringify({ step_index, ...step, ...(time && { created_at: `2030-01-02T${time}Z` }) }),
      )
      .join('\n') + '\n',
  );
  const [outcome] = (await pageOf(world, repository)).outcomes;
  assert.deepEqual(outcome!.sessionSeconds, { implementer: 20 + 30 });
  assert.equal(outcome!.absence.helper, 'unused');
});

test('a number that the session corrects at once takes no work from its change, an early one stays', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { mark, change, squash } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000040${digit}`;
  const name = async (minute: string, folder: string, architect: string, pull: number) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: architect };
    const now = () => new Date(`2030-01-02T${minute}:30Z`);
    const words = ['--role', 'architect', '--pull-request', String(pull)];
    const argv = ['observe', 'session', '--repository', folder, ...words];
    assert.equal(await run(argv, { ...world.host, environment, now }), EXIT.passed);
  };
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  // The first architect types a number that nobody has yet, and corrects it a minute later.
  const mine = change('mine', at('10:00'));
  await name('10:05', mine, session(1), 32);
  await name('10:06', mine, session(1), 31);
  await mark(mine, '10:08', session(2));
  squash(mine, at('10:10'), 31);
  // The number goes to another change. Its own architect names it before an implementer writes it anew.
  const main = 'refs/remotes/origin/main';
  const other = change('other', at('10:20'), main);
  await name('10:21', other, session(3), 32);
  git(other, at('10:25'), 'reset', '--quiet', '--soft', main);
  commit(other, at('10:25'), 'more.txt', 'All of it');
  await mark(other, '10:26', session(4));
  squash(other, at('10:30'), 32);
  // Each answer costs a different power of two, so a sum names its answers.
  sessionElsewhere(world, { '10:04': OUTPUT, '10:06': 2 * OUTPUT }, session(1));
  sessionElsewhere(world, { '10:07': 4 * OUTPUT }, session(2));
  sessionElsewhere(world, { '10:21': 8 * OUTPUT }, session(3));
  sessionElsewhere(world, { '10:24': 16 * OUTPUT }, session(4));

  const { outcomes, unbound } = await pageOf(world, repository);
  const usd = (nano: string) => Number(nano) / 1e9;
  const costs = outcomes.flatMap(({ id, work }) =>
    ['31', '32'].includes(id)
      ? [[id, work.map(({ role, cost }) => [role, usd(cost!.max)]).sort()] as const]
      : [],
  );
  assert.deepEqual(
    new Map(costs),
    new Map([
      [
        '31',
        [
          ['architect', priceOf(2)],
          ['implementer', priceOf(4)],
        ],
      ],
      [
        '32',
        [
          ['architect', priceOf(8)],
          ['implementer', priceOf(16)],
        ],
      ],
    ]),
  );
  // What was done before the slip stays visible without a change.
  assert.equal(
    unbound.reduce((sum, { cost }) => sum + usd(cost.max), 0),
    priceOf(1),
  );
});

test('an answer at a speed without a price keeps the cost of its change incomplete', async (t) => {
  for (const speed of ['standard', 'fast']) {
    const { world, repository, worktree } = project(t, 'tests');
    const folder = realpathSync.native(worktree).replace(/[^A-Za-z0-9]/gu, '-');
    const file = join(world.home, '.claude', 'projects', folder, `${SESSION_CANARY}.jsonl`);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes('"speed":"standard"'));
    writeFileSync(file, text.replaceAll('"speed":"standard"', `"speed":"${speed}"`));
    const [outcome] = (await pageOf(world, repository)).outcomes;
    assert.equal(outcome!.complete, speed === 'standard');
    assert.equal('cost/missing_cost' in outcome!.missing, speed === 'fast');
  }
});
