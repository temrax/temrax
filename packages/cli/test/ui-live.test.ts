// The service is started only by the local command. All figures belong to disposable projects.
import assert from 'node:assert/strict';
import fs, { readFileSync, readdirSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from 'node:net';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { liveShell, type PageData } from '../src/ui/page.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { remoteFileHint, whereToOpen } from '../src/ui/browser.ts';
import { displayFor } from '../src/ui/live-session.ts';
import { fetchAndClose } from './support/fetch-and-close.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { makeWorld } from './support/world.ts';

const terminal = () => ({ show: () => {}, ask: async () => null });

test('only the live page may add a network listener in shipped sources', () => {
  const packages = fileURLToPath(new URL('../../', import.meta.url));
  const unexpected: string[] = [];
  function check(folder: string) {
    for (const item of readdirSync(join(packages, folder), { withFileTypes: true })) {
      if (item.name.startsWith('.') || item.name === 'node_modules') continue;
      const name = folder + '/' + item.name;
      if (item.isDirectory()) check(name);
      if (!item.isFile() || !/[.][cm]?[jt]s$/u.test(name)) continue;
      const source = readFileSync(join(packages, name), 'utf8');
      if (name === 'cli/src/ui/live-service.ts') continue;
      // The macOS keeper accepts a local Unix socket path.
      const checked =
        name === 'supervisor/src/darwin/channel.ts'
          ? source.replace('server.listen(path)', '')
          : source;
      if (/\.\s*listen\s*\(/u.test(checked)) unexpected.push(name);
    }
  }
  for (const pkg of readdirSync(packages, { withFileTypes: true })) {
    if (!pkg.isDirectory() || pkg.name.startsWith('.') || pkg.name === 'node_modules') continue;
    const src = pkg.name + '/src';
    if (existsSync(join(packages, src))) check(src);
  }
  assert.deepEqual(unexpected, []);
});

test('only a local interactive start with a browser offers a live page', (t) => {
  const { host, root } = makeWorld(t);
  const open = async () => true;
  const local = { ...host, terminal, liveBrowser: () => open };
  assert.deepEqual(displayFor(local, root), { open });
  assert.ok('reason' in displayFor({ ...local, terminal: () => null }, root));
  assert.ok('reason' in displayFor({ ...local, liveBrowser: () => null }, root));
  for (const setting of [
    { CI: 'true' },
    { SSH_CONNECTION: 'remote' },
    { CLAUDECODE: '1' },
    { TEMRAX_UI: 'file' },
  ]) {
    const environment = { ...host.environment, ...setting };
    assert.ok('reason' in displayFor({ ...local, environment }, root));
  }
});

test('file and no-open avoid a listener even with a local terminal and browser', async (t) => {
  const world = makeWorld(t);
  const { repository, store } = observed(world, { schemaVersion: 2 });
  const args = [
    'ui',
    '--repository',
    repository,
    '--root',
    store,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
  ];
  const listen = t.mock.method(Server.prototype, 'listen');
  const shown: string[] = [];
  const host = {
    ...world.host,
    terminal,
    liveBrowser: () => assert.fail('unexpected live start'),
    showPage: async (file: string) => shown.push(file) > 0,
  };
  for (const option of ['--file', '--no-open']) {
    assert.equal(await run([...args, option], host), 0);
    const { page, opened } = JSON.parse(world.lines.at(-1)!);
    assert.equal(opened, option === '--file');
    assert.deepEqual(shown, [page]);
    const html = readFileSync(page, 'utf8');
    assert.equal(dataOf(html).journal.state, 'collected');
    assert.match(html, /<meta name="referrer" content="no-referrer">/u);
    assert.doesNotMatch(html, /connectPage\(|connect-src 'self'|#open=/u);
  }
  for (const setting of [
    { TEMRAX_UI: 'file' },
    { CLAUDECODE: '1' },
    { CI: 'true' },
    { SSH_CLIENT: 'remote' },
  ]) {
    const environment = { ...host.environment, ...setting };
    const before = shown.length;
    assert.equal(await run(args, { ...host, environment }), 0);
    const { page, opened } = JSON.parse(world.lines.at(-1)!);
    const desktop = !('CI' in setting || 'SSH_CLIENT' in setting);
    assert.equal(opened, desktop);
    if (desktop) assert.equal(shown[before], page);
    else assert.equal(shown.length, before);
    assert.doesNotMatch(readFileSync(page, 'utf8'), /connectPage\(|connect-src 'self'|#open=/u);
  }
  const container = {
    ...host,
    environment: { ...host.environment, DISPLAY: ':0' },
    inContainer: () => 'podman' as const,
  };
  assert.equal(await run(args, container), 0);
  assert.equal(JSON.parse(world.lines.at(-1)!).opened, false);
  assert.match(world.output.stderr, /podman cp/u);
  assert.equal(await run([...args, '--file'], container), 0);
  assert.equal(JSON.parse(world.lines.at(-1)!).opened, true);
  assert.equal(await run(['observe', ...args.slice(1)], host), 0);
  for (const command of [
    'init',
    'verify',
    'review',
    'deliver',
    'gate',
    'doctor',
    'agents',
    'keys',
  ]) {
    assert.equal(await run([command, '--unknown-option'], host), 3, command);
  }
  assert.equal(listen.mock.callCount(), 0);
});

test('one file transfer hint names the nearest available way to retrieve it', (t) => {
  const { host, root } = makeWorld(t);
  for (const [environment, word] of [
    [{ CODESPACES: 'true', DEVCONTAINER: 'yes', SSH_CLIENT: 'remote' }, 'gh codespace cp'],
    [{ REMOTE_CONTAINERS: 'true', SSH_CONNECTION: 'remote' }, 'docker cp'],
    [{ DEVCONTAINER: 'yes' }, 'docker cp'],
    [{ SSH_CLIENT: 'remote' }, 'scp'],
  ] as const) {
    const hint = whereToOpen('sample.html', environment);
    assert.ok(hint.includes(word));
    assert.equal(hint.split('\n').length, 2);
    assert.ok(
      'reason' in
        displayFor(
          { ...host, terminal, environment, liveBrowser: () => assert.fail('remote browser') },
          root,
        ),
    );
  }
  assert.match(
    remoteFileHint({}, () => true)!,
    /docker cp/u,
  );
  assert.match(
    remoteFileHint({ SSH_CLIENT: 'remote' })!,
    /Copy the file to your own computer first, for example with scp\./u,
  );
});

test('the live page gives the browser a usable port when the system first chooses a blocked one', async (t) => {
  const address = Server.prototype.address;
  const blocked = [6000, 10080];
  t.mock.method(Server.prototype, 'address', function (this: Server) {
    const actual = address.call(this);
    if (!actual || typeof actual === 'string') return actual;
    return { ...actual, port: blocked.shift() ?? actual.port };
  });
  const page = await startLivePage(liveShell());
  t.after(() => page.stop());
  const url = new URL(page.address);
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(!['6000', '10080'].includes(url.port));
  assert.equal((await fetchAndClose(url.origin)).status, 200);
});

test('the live page gives up and closes its listener when every assigned port is blocked', async (t) => {
  const servers = new Set<Server>();
  t.mock.method(Server.prototype, 'address', function (this: Server) {
    servers.add(this);
    return { address: '127.0.0.1', family: 'IPv4', port: 6667 };
  });
  await assert.rejects(async () => {
    const page = await startLivePage(liveShell());
    await page.stop();
  }, /No local UI address/u);
  assert.ok(servers.size > 0);
  for (const server of servers) assert.equal(server.listening, false);
});

test('a refused local port still gives the file and explains how to open it', async (t) => {
  const world = makeWorld(t);
  const { repository, store } = observed(world, { schemaVersion: 2 });
  const host = {
    ...world.host,
    terminal,
    liveBrowser: () => async () => assert.fail('no browser without a listener'),
  };
  t.mock.method(Server.prototype, 'listen', () => {
    throw Object.assign(new Error('not for display'), { syscall: 'listen', code: 'EACCES' });
  });
  const args = [
    'ui',
    '--repository',
    repository,
    '--root',
    store,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
  ];
  assert.equal(await run(args, host), 0);
  const { page, opened } = JSON.parse(world.lines.at(-1)!);
  assert.equal(opened, false);
  assert.equal(dataOf(readFileSync(page, 'utf8')).journal.state, 'collected');
  assert.match(world.output.stderr, /refused the local port.*temrax ui --file/u);
  assert.doesNotMatch(world.output.stderr, /not for display/u);
});

test('a held page stays intact and ui names it until the next successful write', async (t) => {
  const world = makeWorld(t);
  const { repository, store } = observed(world, { schemaVersion: 2 });
  const args = [
    'ui',
    '--no-open',
    '--repository',
    repository,
    '--root',
    store,
    '--main',
    MAIN,
    '--delivery-pattern',
    PATTERN,
  ];
  assert.equal(await run(args, world.host), 0);
  const { page } = JSON.parse(world.lines.pop()!);
  const saved = readFileSync(page);
  const rename = fs.renameSync;
  let held = true;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (held && to === page) throw Object.assign(new Error('private detail'), { code: 'EPERM' });
    rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(await run(args, world.host), 3);
  const result = JSON.parse(world.lines.pop()!);
  assert.equal(result.refusal, 'page_unwritable');
  assert.ok(result.message.includes(basename(page)));
  assert.match(result.message, /another program.*[Cc]lose.*temrax ui again/iu);
  assert.ok(!result.message.includes(dirname(page)));
  assert.doesNotMatch(result.message, /private detail/u);
  assert.deepEqual(readFileSync(page), saved);
  assert.ok(!readdirSync(dirname(page)).some((entry) => entry.endsWith('.tmp')));

  held = false;
  assert.equal(await run(args, world.host), 0);
  assert.equal(JSON.parse(world.lines.pop()!).page, page);
  assert.equal(dataOf(readFileSync(page, 'utf8')).journal.state, 'collected');
});

const first: PageData = {
  format: 'temrax-ui/1',
  generatedAt: '2030-01-01T00:00:00.000Z',
  project: { name: 'local-only-example-project', github: null },
  journal: { state: 'collected', code: null, message: null, lastCollection: null },
  cost: null,
};

test('one launch admits one tab and only its own origin can read the complete figures', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let now = 0;
  const page = await startLivePage(liveShell(), () => now);
  t.after(() => page.stop());
  const { hostname, port, origin, hash } = new URL(page.address);
  assert.equal(hostname, '127.0.0.1');
  assert.ok(Number(port) > 0);
  const code = hash.slice('#open='.length);
  assert.equal(Buffer.from(code, 'base64url').length, 32);
  const headers = { origin, 'content-type': 'application/json' };
  const post = (path: string, body: object, extra: Record<string, string> = {}) =>
    fetchAndClose(origin + path, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
  async function refused(request: Promise<Response>) {
    const response = await request;
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal((await response.text()).length, 0);
  }
  page.publish(first);
  const shell = await fetchAndClose(origin);
  assert.equal(shell.status, 200);
  assert.equal(shell.headers.get('cache-control'), 'no-store');
  assert.equal(shell.headers.get('referrer-policy'), 'same-origin');
  const policy = shell.headers.get('content-security-policy')!;
  assert.match(policy, /default-src 'none'/u);
  assert.match(policy, /connect-src 'self'/u);
  assert.match(policy, /frame-ancestors 'none'/u);
  const html = await shell.text();
  assert.match(html, /<meta name="referrer" content="same-origin">/u);
  await refused(post('/open', { code }, { origin: 'null' }));
  assert.ok(!html.includes(first.project.name) && !html.includes(code));
  const other = {
    origin: 'http://127.0.0.1:' + (Number(port) === 65535 ? 65534 : Number(port) + 1),
  };
  await refused(post('/open', { code }, other));
  const opened = await post('/open', { code });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get('set-cookie'), null);
  const { right } = await opened.json();
  assert.equal(Buffer.from(right, 'base64url').length, 32);
  assert.ok(right !== code && !html.includes(right));
  const auth = { authorization: 'Bearer ' + right };
  await refused(post('/open', { code }));
  await refused(post('/state', { since: 0 }));
  await refused(post('/snapshot', { generation: 1 }, { ...auth, ...other }));
  await refused(post('/snapshot', { generation: 1, path: 'example' }, auth));
  await refused(post('/collect', {}, auth));
  const state = (since: number) => post('/state', { since }, auth).then((res) => res.json());
  const snapshot = (generation: number) => post('/snapshot', { generation }, auth);
  assert.deepEqual(await state(0), {
    generation: 1,
    stale: false,
    refreshing: false,
    overview: first,
  });
  assert.equal(await page.claimed, true);
  // The first read on waking may arrive before the timer has run.
  now += 120_000;
  assert.deepEqual(await state(1), { generation: 1, stale: false, refreshing: false });
  assert.deepEqual(await (await snapshot(1)).json(), first);
  // On another wake the timer runs first. A background tab may not poll for a minute.
  now += 3_600_000;
  t.mock.timers.tick(1_000);
  const seconds = (count: number) => {
    for (let i = 0; i < count; i++) {
      now += 1_000;
      t.mock.timers.tick(1_000);
    }
  };
  seconds(60);
  assert.deepEqual(await state(1), { generation: 1, stale: false, refreshing: false });
  page.refreshing();
  assert.deepEqual(await state(1), { generation: 1, stale: false, refreshing: true });
  page.stale();
  assert.deepEqual(await state(1), { generation: 1, stale: true, refreshing: false });
  assert.deepEqual(await (await snapshot(1)).json(), first);
  page.stale('Another collection is still running.');
  assert.deepEqual(await state(1), {
    generation: 1,
    stale: true,
    refreshing: false,
    problem: 'Another collection is still running.',
  });
  const second = { ...first, generatedAt: '2030-01-01T01:00:00.000Z' };
  page.publish(second);
  assert.equal((await snapshot(1)).status, 409);
  assert.deepEqual(await state(1), {
    generation: 2,
    stale: false,
    refreshing: false,
    overview: second,
  });
  assert.deepEqual(await (await snapshot(2)).json(), second);
  assert.equal((await post('/close', {}, auth)).status, 200);
  assert.deepEqual(await state(2), { generation: 2, stale: false, refreshing: false });
  const complete: PageData = {
    ...first,
    cost: {
      outcomes: [],
      unbound: [],
      earlier: 0,
      startKnown: true,
      unfetched: 0,
      setup: null,
      unnamed: false,
      current: [],
      matrix: [],
      changes: [],
    },
  };
  page.publish(complete);
  const summary = (await state(2)).overview;
  assert.equal(summary.outcomeCount, 0);
  assert.equal(summary.cost, null);
  assert.deepEqual(await (await snapshot(3)).json(), complete);
  assert.equal((await post('/close', {}, auth)).status, 200);
  assert.deepEqual(await state(3), { generation: 3, stale: false, refreshing: false });
  seconds(89);
  assert.deepEqual(await state(3), { generation: 3, stale: false, refreshing: false });
  seconds(90);
  await page.closed;
  await assert.rejects(fetchAndClose(origin));
  await page.stop();
  await page.closed;
});
