import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Worker } from 'node:worker_threads';
import { world } from '../../observer/test/support/world.ts';
import { processHost } from '../src/host.ts';
import { positionOf } from '../src/ui/live-inputs.ts';
import { runLivePage } from '../src/ui/live-session.ts';
import { startLivePage, type LivePage } from '../src/ui/live-service.ts';
import { fetchAndClose } from './support/fetch-and-close.ts';

// The reader answers immediately. Only notifications explicitly delivered by a test get through.
async function connectedPage(t: TestContext) {
  const root = world(t, { repository: false });
  const repository = join(root, 'linked');
  const git = join(root, 'main', '.git');
  const local = join(git, 'worktrees', 'linked');
  const config = join(root, 'configuration');
  const folder = join(root, 'stream');
  const heads = join(git, 'refs', 'heads');
  for (const dir of [
    repository,
    local,
    config,
    heads,
    join(folder, 'inbox'),
    join(folder, 'journal'),
  ])
    mkdirSync(dir, { recursive: true });
  writeFileSync(join(repository, '.git'), 'gitdir: ' + local + '\n');
  writeFileSync(join(config, 'temrax.config.json'), '{"schemaVersion":2}');
  for (const branch of ['one', 'two']) writeFileSync(join(heads, branch), 'a'.repeat(40) + '\n');
  writeFileSync(join(local, 'HEAD'), 'ref: refs/heads/one\n');
  const store = { repository, folder, ref: null };
  const listeners = new Map<string, fs.WatchListener<string>>();
  t.mock.method(
    fs,
    'watch',
    (path: string, _options: unknown, listener: fs.WatchListener<string>) => {
      listeners.set(path, listener);
      return { on() {}, close: () => listeners.delete(path) };
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const started = Promise.withResolvers<void>();
  let collections = 0;
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, command: string) {
    assert.equal(command, 'collect');
    collections++;
    const data = {
      format: 'temrax-ui/1',
      generatedAt: '2030-01-01T00:00:00.000Z',
      project: { name: 'toy', github: null },
      journal: { state: 'collected', code: null, message: null, lastCollection: null },
      cost: null,
    };
    this.emit('message', {
      kind: 'snapshot',
      phase: 'fresh',
      read: { ...store, position: positionOf(store) },
      snapshot: { page: 'toy.html', data },
    });
    this.emit('message', { kind: 'done' });
    started.resolve();
  });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 0;
  const opened = Promise.withResolvers<LivePage>();
  const result = runLivePage(
    { ...processHost(), environment: {}, home: root, output() {}, write() {} },
    ['--repository', repository, '--config-dir', config],
    repository,
    async () => true,
    async () => null,
    async (shell, _, actions) => {
      const page = await startLivePage(shell, () => now, actions);
      opened.resolve(page);
      return page;
    },
  );
  const page = await Promise.race([opened.promise, result.then(() => assert.fail('No live page'))]);
  t.after(async () => {
    await page.stop();
    await result;
  });
  const { origin, hash } = new URL(page.address);
  const headers: Record<string, string> = { origin, 'content-type': 'application/json' };
  async function post(route: string, body: object) {
    const reply = await fetchAndClose(origin + route, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(reply.status, 200);
    return reply.json();
  }
  const { right } = await post('/open', { code: hash.slice(6) });
  headers.authorization = 'Bearer ' + right;
  const state = () => post('/state', { since: 1 });
  await state();
  await started.promise;
  return {
    local,
    config,
    heads,
    folder,
    listeners,
    state,
    collections: () => collections,
    close: () => post('/close', {}),
    tick(ms: number) {
      now += ms;
      t.mock.timers.tick(ms);
    },
  };
}

test('a linked checkout and an explicit configuration directory notify the running reader', async (t) => {
  const page = await connectedPage(t);
  for (const [folder, name, text] of [
    [page.local, 'HEAD', 'ref: refs/heads/two\n'],
    [page.local, 'config.worktree', '[core]\n\tbare = false\n'],
    [page.config, 'temrax.config.json', '{}'],
  ] as const) {
    const before = page.collections();
    writeFileSync(join(folder, name), text);
    page.listeners.get(folder)?.('change', name);
    page.tick(500);
    assert.equal(page.collections(), before + 1, name);
    page.listeners.get(folder)?.('change', name);
    page.tick(500);
    assert.equal(page.collections(), before + 1, 'duplicate ' + name);
  }
});

test('a quiet minute recovers missed changes without publishing an unchanged generation', async (t) => {
  const page = await connectedPage(t);
  page.tick(60_000);
  assert.deepEqual(await page.state(), { generation: 1, stale: false, refreshing: false });
  assert.equal(page.collections(), 1);
  for (const [path, text] of [
    [join(page.local, 'HEAD'), 'ref: refs/heads/two\n'],
    [join(page.local, 'config.worktree'), '[core]\n\tbare = false\n'],
    [join(page.config, 'temrax.config.json'), '{}'],
    [join(page.heads, 'two'), 'b'.repeat(40) + '\n'],
    [join(page.folder, 'journal', '0000000000000000.jsonl'), 'entry\n'],
    [join(page.folder, 'journal', '0000000000000000.jsonl'), 'other\n'],
  ] as const) {
    const before = page.collections();
    writeFileSync(path, text);
    page.tick(60_000);
    await page.state();
    page.tick(500);
    assert.equal((await page.state()).generation, before + 1);
  }
  const last = page.collections();
  page.tick(60_000);
  assert.equal((await page.state()).generation, last);
});

test('neither a notification nor a due check collects while the tab is closed for reload', async (t) => {
  const page = await connectedPage(t);
  page.tick(55_000);
  await page.close();
  writeFileSync(join(page.local, 'HEAD'), 'ref: refs/heads/two\n');
  page.listeners.get(page.local)?.('change', 'HEAD');
  page.tick(10_000);
  assert.equal(page.collections(), 1);
  await page.state();
  page.tick(1_000);
  assert.equal(page.collections(), 2);
});
