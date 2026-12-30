// Close the real listener as soon as the first worker starts. The browser cannot start another one.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { programOnPath } from '@temrax/core/project-files';
import { acquireLock } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { ui } from '../src/ui.ts';
import { lastPage } from '../src/ui/last-page.ts';
import { startLivePage, type LivePage } from '../src/ui/live-service.ts';
import { runLivePage, windowsReaderEnvironment } from '../src/ui/live-session.ts';
import { writeStartFile } from '../src/ui/start-file.ts';
import { fetchAndClose } from './support/fetch-and-close.ts';
import { MAIN, PATTERN, observed } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { gitPath, makeWorld } from './support/world.ts';

test('a reader with only Path can find Git outside the usual installation', async (t) => {
  const { root, repository } = makeWorld(t);
  const folder = join(root, 'user tools');
  mkdirSync(folder);
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const git = join(folder, name);
  copyFileSync(gitPath(), git);
  const reader = new Worker(
    "require('node:worker_threads').parentPort.postMessage(process.env.PATH)",
    {
      eval: true,
      env: windowsReaderEnvironment({ Path: folder }),
    },
  );
  const [path] = await once(reader, 'message');
  assert.equal(programOnPath([repository], [name], path)?.found, git);
});

const resources = () =>
  process
    .getActiveResourcesInfo()
    .filter((name) => /^(?:MessagePort|FSEventWrap|TCPServerWrap|Timeout|ProcessWrap)$/u.test(name))
    .sort();

const watcherCount = (names: string[]) => names.filter((name) => name === 'FSEventWrap').length;

function readerProject(t: TestContext) {
  const world = makeWorld(t);
  const { repository, store } = observed(world, { schemaVersion: 2 });
  const args = [
    '--repository',
    repository,
    '--root',
    store,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
  ];
  const variable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[variable];
  process.env[variable] = world.home;
  t.after(() => {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  });
  return { world, args, repository, store };
}

for (const saved of [true, false]) {
  test(
    saved
      ? 'closing the live tab uses the complete file without a second collection'
      : 'closing the live tab finishes the first collection once without reopening',
    async (t) => {
      const { world, args, repository, store } = readerProject(t);
      const { host, home, lines } = world;
      let prior = null;
      if (saved) {
        assert.equal(await ui([...args, '--no-open'], host), 0);
        const { page } = JSON.parse(lines.pop()!);
        const source = {
          repository,
          folder: basename(page, '.html'),
          account: async () => undefined,
        };
        prior = await lastPage(host, source, args);
        assert.ok(prior);
      }
      // Git can exit before Windows releases its process handle. Let setup finish first.
      await t.waitFor(() => assert.ok(!resources().includes('ProcessWrap')), { timeout: 30_000 });
      await setImmediate();
      const before = resources();
      const interrupts = process.listenerCount('SIGINT');
      let service: LivePage;
      let file = '';
      let origin = '';
      let opens = 0;
      const started = Promise.withResolvers<void>();
      const result = runLivePage(
        {
          ...host,
          output(channel, bytes) {
            host.output(channel, bytes);
            if (world.output.stderr.includes('Live page open.')) started.resolve();
          },
        },
        args,
        repository,
        async (address, consumed) => {
          opens++;
          file = writeStartFile(home, address, consumed);
          const url = new URL(address);
          origin = url.origin;
          const headers: Record<string, string> = { origin, 'content-type': 'application/json' };
          const post = async (route: string, data: object) => {
            const response = await fetchAndClose(origin + route, {
              method: 'POST',
              headers,
              body: JSON.stringify(data),
            });
            assert.equal(response.status, 200);
            return response.json();
          };
          const { right } = await post('/open', { code: url.hash.slice(6) });
          headers.authorization = 'Bearer ' + right;
          await post('/state', { since: 0 });
          await started.promise;
          await service.stop();
          return true;
        },
        async () => prior,
        async (shell) => {
          service = await startLivePage(shell);
          t.after(() => service.stop());
          return service;
        },
      );
      assert.equal(await result, 'live');
      assert.equal(opens, 1);
      assert.equal(lines.length, 1);
      const record = JSON.parse(lines[0]!);
      assert.equal(record.exit, 0);
      assert.equal(record.opened, true);
      assert.equal(record.journal, saved ? 'stored' : 'collected');
      if (saved) assert.equal(record.page, prior!.page);
      assert.equal(dataOf(readFileSync(record.page, 'utf8')).journal.state, 'collected');
      const reports = join(store, '.temrax', 'observation', 'operational', 'reports');
      assert.equal(readdirSync(reports).filter((name) => name.endsWith('.json')).length, 1);
      assert.equal(
        world.output.stderr.split('Finishing the first collection').length - 1,
        saved ? 0 : 1,
      );
      assert.equal(existsSync(file), false);
      assert.equal(process.listenerCount('SIGINT'), interrupts);
      await assert.rejects(fetchAndClose(origin));
      // Windows can finish closing watchers on a later I/O turn. waitFor has its own timers.
      await t.waitFor(() => assert.equal(watcherCount(resources()), watcherCount(before)), {
        timeout: 30_000,
      });
      await setImmediate();
      assert.deepEqual(resources(), before);
    },
  );
}

test('a busy first collection keeps retrying and the first success writes its report immediately', async (t) => {
  const { world, args, repository, store } = readerProject(t);
  const folder = join(store, '.temrax', 'observation', 'operational');
  const retired = join(folder, 'retired-locks');
  mkdirSync(retired, { recursive: true });
  const lock = acquireLock(folder, { retired });
  assert.equal(lock.status, 'acquired');
  const reports = () => {
    const path = join(folder, 'reports');
    return existsSync(path) ? readdirSync(path).filter((name) => name.endsWith('.json')) : [];
  };
  const closed = Promise.withResolvers<void>();
  const delays = [2_000, 5_000, 10_000, 30_000, 30_000];
  const attempts: string[] = [];
  let starts = 0;
  let written = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page: LivePage = {
    address: '',
    consumed: new AbortController().signal,
    claimed: Promise.resolve(true),
    closed: closed.promise,
    refreshing() {
      starts++;
    },
    stale(reason) {
      attempts.push(reason!);
      const delay = delays.shift();
      assert.ok(delay);
      assert.deepEqual(reports(), []);
      assert.match(reason!, /Attempted .* UTC\./u);
      const broken = join(folder, 'collector.lock');
      if (delays.length) {
        assert.match(reason!, /Another collection is still running/u);
        assert.doesNotMatch(reason!, /run temrax/iu);
        if (delays.length === 1) {
          lock.lease.release();
          mkdirSync(broken);
          writeFileSync(join(broken, 'owner.json'), 'not an owner');
        }
      } else {
        assert.match(
          reason!,
          /The collection lock cannot be read\. Check access to the observation folder/u,
        );
        renameSync(broken, join(folder, 'damaged-lock'));
      }
      queueMicrotask(() => {
        t.mock.timers.tick(delay - 1);
        assert.equal(starts, attempts.length);
        t.mock.timers.tick(1);
        assert.equal(starts, attempts.length + 1);
      });
    },
    publish(data) {
      assert.equal(data.journal.state, 'collected');
      written = reports().length;
      closed.resolve();
    },
    readerStopped: assert.fail,
    async stop() {
      closed.resolve();
    },
  };
  await runLivePage(
    world.host,
    args,
    repository,
    async () => true,
    async () => null,
    async () => page,
  );
  assert.equal(attempts.length, 5);
  assert.ok(world.output.stderr.includes(attempts.at(-1)!));
  assert.equal(written, 1);
  assert.equal(reports().length, 1);
  assert.equal(JSON.parse(world.lines[0]!).journal, 'collected');
});

test('a reader that exits unexpectedly tells the tab and terminal and returns one failure', async (t) => {
  const { world, args } = readerProject(t);
  const lost = Promise.withResolvers<void>();
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker) {
    this.once('exit', () => lost.resolve());
    void this.terminate();
  });
  const notice = Promise.withResolvers<{ origin: string; reason: string }>();
  const exit = await run(['ui', ...args], {
    ...world.host,
    terminal: () => ({ show() {}, ask: async () => null }),
    liveBrowser: () => async (address) => {
      const { origin, hash } = new URL(address);
      const headers: Record<string, string> = { origin, 'content-type': 'application/json' };
      const post = async (route: string, body: object) => {
        const response = await fetchAndClose(origin + route, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        });
        return response.json();
      };
      const { right } = await post('/open', { code: hash.slice(6) });
      headers.authorization = 'Bearer ' + right;
      await post('/state', { since: 0 });
      await lost.promise;
      notice.resolve({ origin, reason: (await post('/state', { since: 0 })).stopped });
      return true;
    },
  });
  assert.equal(exit, EXIT.failed);
  assert.equal(world.lines.length, 1);
  assert.equal(JSON.parse(world.lines[0]!).exit, EXIT.failed);
  const { origin, reason } = await notice.promise;
  assert.match(reason, /reader stopped unexpectedly.*ui --file/u);
  assert.ok(world.output.stderr.includes(reason));
  await assert.rejects(fetchAndClose(origin));
});

for (const failure of ['busy', 'thrown'] as const) {
  test('closing during a retry finishes the first file after ' + failure, async (t) => {
    const { world, args, repository } = readerProject(t);
    const closed = Promise.withResolvers<void>();
    let attempts = 0;
    const send = Worker.prototype.postMessage;
    t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, command: string) {
      if (command !== 'collect' || ++attempts !== 1) return send.call(this, command);
      const notice =
        failure === 'busy'
          ? { kind: 'failed', result: { page: 'incomplete.html', journal: 'busy', code: 'busy' } }
          : { kind: 'failed', message: 'Could not read this project.' };
      queueMicrotask(() => this.emit('message', notice));
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const page: LivePage = {
      address: '',
      consumed: new AbortController().signal,
      claimed: Promise.resolve(true),
      closed: closed.promise,
      refreshing() {
        if (attempts === 1) closed.resolve();
      },
      stale() {
        queueMicrotask(() => t.mock.timers.tick(2_000));
      },
      publish() {},
      readerStopped: assert.fail,
      async stop() {
        closed.resolve();
      },
    };
    assert.equal(
      await runLivePage(
        world.host,
        args,
        repository,
        async () => true,
        async () => null,
        async () => page,
      ),
      'live',
    );
    assert.equal(attempts, 2);
    assert.match(world.output.stderr, /Finishing the first collection/u);
    assert.equal(world.lines.length, 1);
    const result = JSON.parse(world.lines[0]!);
    assert.equal(result.exit, 0);
    assert.equal(result.journal, 'collected');
    assert.equal(dataOf(readFileSync(result.page, 'utf8')).journal.state, 'collected');
  });
}

test('Ctrl+C after a complete page reports the process exit in JSON', async (t) => {
  const { world, args, repository } = readerProject(t);
  const existing = new Set(process.listeners('SIGINT'));
  const closed = Promise.withResolvers<void>();
  const interrupted = new Error('process exited');
  let exit: number | undefined;
  t.mock.method(process, 'exit', (code: number) => {
    exit = code;
    throw interrupted;
  });
  const page: LivePage = {
    address: '',
    consumed: new AbortController().signal,
    claimed: Promise.resolve(true),
    closed: closed.promise,
    refreshing() {},
    stale: assert.fail,
    publish() {
      const interrupt = process.listeners('SIGINT').find((fn) => !existing.has(fn));
      assert.ok(interrupt);
      queueMicrotask(() => interrupt('SIGINT'));
    },
    readerStopped: assert.fail,
    async stop() {
      closed.resolve();
    },
  };
  await assert.rejects(
    runLivePage(
      world.host,
      args,
      repository,
      async () => true,
      async () => null,
      async () => page,
    ),
    (error) => error === interrupted,
  );
  assert.equal(exit, 130);
  assert.equal(world.lines.length, 1);
  assert.equal(JSON.parse(world.lines[0]!).exit, 130);
});

test('watchPublications passes startedAgentsEpoch and schedules a follow-up collection when publish preserves newer agents', async (t) => {
  const { world, args, repository } = readerProject(t);
  const closed = Promise.withResolvers<void>();
  let epoch = 0;
  const seenEpochs: Array<number | undefined> = [];
  const page: LivePage = {
    address: '',
    consumed: new AbortController().signal,
    claimed: Promise.resolve(true),
    closed: closed.promise,
    agentsEpoch() {
      return epoch;
    },
    refreshing() {},
    stale: assert.fail,
    publish(_data, _encoded, startedAgentsEpoch) {
      seenEpochs.push(startedAgentsEpoch);
      if (seenEpochs.length === 1) {
        if (startedAgentsEpoch !== 0) {
          closed.resolve();
          return false;
        }
        epoch = 1;
        return true;
      }
      closed.resolve();
      return false;
    },
    readerStopped: assert.fail,
    async stop() {
      closed.resolve();
    },
  };
  await runLivePage(
    world.host,
    args,
    repository,
    async () => true,
    async () => null,
    async () => page,
  );
  assert.deepEqual(seenEpochs, [0, 1]);
});
