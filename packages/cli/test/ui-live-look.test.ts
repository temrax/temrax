import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import threads, { Worker, type WorkerOptions } from 'node:worker_threads';
import { world } from '../../observer/test/support/world.ts';
import { processHost } from '../src/host.ts';
import { positionOf } from '../src/ui/live-inputs.ts';
import { runLivePage } from '../src/ui/live-session.ts';
import { startLivePage, type LivePage } from '../src/ui/live-service.ts';
import { fetchAndClose } from './support/fetch-and-close.ts';

type Layout = 'ordinary' | 'linked' | 'bare' | 'submodule' | 'separate' | 'reftable' | 'unknown';

// The reader answers immediately. Only notifications explicitly delivered by a test get through.
async function connectedPage(t: TestContext, layout: Layout = 'linked') {
  const root = world(t, { repository: false });
  const repository = join(root, 'linked');
  const git = {
    linked: join(root, 'main', '.git'),
    ordinary: join(repository, '.git'),
    bare: join(root, '.bare'),
    submodule: join(root, '.git', 'modules', 'linked'),
    separate: join(root, 'separate metadata'),
    reftable: join(repository, '.git'),
    unknown: join(repository, '.git'),
  }[layout];
  const local = layout === 'linked' || layout === 'bare' ? join(git, 'worktrees', 'linked') : git;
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
  if (git !== join(repository, '.git'))
    writeFileSync(join(repository, '.git'), 'gitdir: ' + local + '\n');
  writeFileSync(join(config, 'temrax.config.json'), '{"schemaVersion":2}');
  for (const branch of ['one', 'two']) writeFileSync(join(heads, branch), 'a'.repeat(40) + '\n');
  writeFileSync(join(local, 'HEAD'), 'ref: refs/heads/one\n');
  const ref = layout === 'linked' ? null : 'refs/temrax/toy/journal';
  let shared: string | null = null;
  const Reader = Worker;
  t.mock.method(threads, 'Worker', function (module: URL, options: WorkerOptions) {
    shared = options.workerData.git;
    return new Reader(module, options);
  });
  if (layout === 'reftable') mkdirSync(join(git, 'reftable'));
  const questions: string[][] = [];
  t.mock.method(
    childProcess,
    'execFile',
    (
      _program: string,
      args: string[],
      _options: unknown,
      done: (error: Error | null, output: Buffer) => void,
    ) => {
      questions.push(args.slice(args.indexOf('rev-parse')));
      const format = layout === 'reftable' ? 'reftable' : 'files';
      done(
        layout === 'unknown' ? Error('unavailable') : null,
        Buffer.from([git, local, format, ''].join('\n')),
      );
      return {};
    },
  );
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
  let duringRead: (() => void) | undefined;
  t.mock.method(Worker.prototype, 'postMessage', function (this: Worker, command: string) {
    assert.equal(command, 'collect');
    collections++;
    const store = { repository, folder, ref, git: shared };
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
    const edit = duringRead;
    duringRead = undefined;
    edit?.();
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
    git,
    questions,
    duringRead(edit: () => void) {
      duringRead = edit;
    },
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

for (const layout of ['ordinary', 'submodule', 'separate', 'bare'] as const) {
  test('Git names the folders once and quiet minutes skip collection: ' + layout, async (t) => {
    const page = await connectedPage(t, layout);
    page.tick(60_000);
    await page.state();
    page.tick(60_000);
    assert.equal(page.collections(), 1);
    assert.ok(page.listeners.has(page.local));
    assert.ok(page.listeners.has(join(page.git, 'refs')));
    writeFileSync(join(page.git, 'packed-refs'), 'b'.repeat(40) + ' refs/temrax/toy/journal\n');
    await page.state();
    page.tick(60_000);
    assert.equal(page.collections(), 2);
    assert.deepEqual(page.questions, [
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir', '--show-ref-format'],
    ]);
  });
}

for (const layout of ['unknown', 'reftable', 'ordinary'] as const) {
  test('an unknown position needs an event, not another minute: ' + layout, async (t) => {
    const page = await connectedPage(t, layout);
    page.tick(500);
    const inbox = join(page.folder, 'inbox');
    const file = '0000000000000000-1-000000-0000000000000000.json';
    if (layout === 'ordinary') writeFileSync(join(inbox, file), '{"schemaVersion":999}');
    const before = page.collections();
    page.listeners.get(inbox)!('change', file);
    page.tick(500);
    assert.equal(page.collections(), before + 1);
    for (let minute = 0; minute < 2; minute++) {
      await page.state();
      page.tick(60_000);
      assert.equal(page.collections(), before + 1);
    }
  });
}

test('an edit undone during a collection forces exactly one more read', async (t) => {
  const page = await connectedPage(t);
  const signal = () => page.listeners.get(page.config)!('change', 'temrax.config.json');
  const save = (text: string) => {
    writeFileSync(join(page.config, 'temrax.config.json'), text);
    signal();
  };
  page.duringRead(() => {
    save('{"other":true}');
    save('{}');
  });
  save('{}');
  page.tick(500);
  assert.equal(page.collections(), 2);
  page.tick(500);
  assert.equal(page.collections(), 3);
  page.tick(60_000);
  assert.equal(page.collections(), 3);
});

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
