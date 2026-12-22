// `temrax ui` holds no private value and always comes about, with or without a browser. Every name and
// value is invented.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Server } from 'node:net';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireLock, createInbox } from '@temrax/observer';
import { observationDefaults } from '@temrax/core/observation';
import { canaries } from '../../observer/test/support/canaries.ts';
import { intervention } from '../../observer/test/support/world.ts';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { browserFor, showPage } from '../src/ui/browser.ts';
import { git, MAIN, observed, PATTERN, PROMPT_CANARY, SESSION_CANARY } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { makeWorld, type World } from './support/world.ts';

const lastLine = (world: World) => JSON.parse(world.lines.at(-1)!);

/** Types `temrax ui` in a folder. */
async function typed(t: TestContext, host: Host, folder: string, ...args: string[]) {
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(folder);
  const exit = await run(['ui', ...args], host);
  process.chdir(before);
  return exit;
}

test('a collected journal becomes one private file, and a failed collection still shows it', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  const inbox = createInbox({ root: project.store, settings: observationDefaults });
  for (const canary of Object.values(canaries))
    inbox.emit(intervention({ note: `see ${canary}`, session: canary }));
  const listen = t.mock.method(Server.prototype, 'listen');
  const shown: string[] = [];
  const host = { ...world.host, showPage: async (file: string) => shown.push(file) > 1 };
  const args = ['--repository', project.repository, '--root', project.store, '--main', MAIN];
  const show = async (...more: string[]) => {
    const before = world.listing(project.repository);
    assert.equal(
      await run(['ui', ...args, '--delivery-pattern', PATTERN, ...more], host),
      EXIT.passed,
    );
    assert.deepEqual(world.listing(project.repository), before);
    const line = lastLine(world);
    return { line, html: readFileSync(String(line.page), 'utf8') };
  };
  const quiet = await show('--no-open');
  assert.deepEqual([shown, quiet.line.opened, quiet.line.journal], [[], false, 'collected']);
  const outcomes = dataOf(quiet.html).cost!.outcomes;
  assert.ok(outcomes.some((item) => item.id === 'TOY.1' && item.cost.valued > 0));
  const own = [PROMPT_CANARY, SESSION_CANARY, project.worktree, world.root, 'toy/one'];
  for (const canary of [...own, 'canary-person', ...Object.values(canaries)])
    for (const form of [canary, JSON.stringify(canary).slice(1, -1)])
      assert.ok(!quiet.html.includes(form), canary);

  // No browser came up the first time. That is no error, and the file is the same one.
  const closed = await show();
  assert.ok(world.output.stderr.includes(String(closed.line.page)));
  const opened = await show();
  assert.deepEqual([closed.line.opened, opened.line.opened], [false, true]);
  assert.deepEqual(shown, [quiet.line.page, quiet.line.page]);
  assert.equal(readdirSync(join(placesOf(world.home).state, 'ui')).length, 1);

  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.ok(held.status === 'acquired');
  const busy = await show('--no-open').finally(() => held.lease.release());
  const { journal: standing, cost } = dataOf(busy.html);
  assert.deepEqual([standing.state, standing.code], ['stored', 'busy']);
  assert.ok(standing.lastCollection);
  assert.deepEqual(
    cost?.outcomes.map((item) => item.id),
    outcomes.map((item) => item.id),
  );
  assert.equal(listen.mock.callCount(), 0);
});

test('a project without any data gets its page, and a folder without a project is refused', async (t) => {
  const world = makeWorld(t);
  const folder = join(world.root, 'fresh');
  mkdirSync(folder);
  git(folder, null, 'init', '--quiet', '--initial-branch=main');
  const pageOf = async () => {
    assert.equal(await typed(t, world.host, folder), EXIT.passed);
    return dataOf(readFileSync(String(lastLine(world).page), 'utf8'));
  };
  const empty = await pageOf();
  assert.deepEqual([empty.journal.state, empty.cost], ['not_set_up', null]);

  // Set up in a project with a history: its earlier changes are no outcomes of Temrax.
  writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(folder, null, 'add', '--', 'temrax.config.json');
  git(
    folder,
    '2030-01-01T00:00:00Z',
    ...['commit', '--quiet', '--no-gpg-sign', '-m', 'Old change (#1)'],
  );
  git(folder, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  const ready = await pageOf();
  assert.equal(ready.journal.state, 'collected');
  // What every client has stands in the matrix of any project.
  const clients = ['architect', 'implementer', 'advisor', 'helper'];
  assert.deepEqual(ready.cost, {
    matrix: clients.map((role) => ({ role, name: null })),
    ...{ outcomes: [], earlier: 1, unfetched: 0, unbound: [] },
    ...{ current: [], changes: [] },
  });

  assert.equal(await typed(t, world.host, world.root), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'missing_option');
});

test('a browser is started only where the user can see it', async () => {
  const file = fileURLToPath(new URL('file:///C:/a%20b/x&y.html'), { windows: true });
  const windows = browserFor(file, 'win32', { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(windows?.[1], ['url.dll,FileProtocolHandler', 'file:///C:/a%20b/x&y.html']);
  const wsl = { WSL_DISTRO_NAME: 'toy', WSL_INTEROP: '/run/toy' };
  assert.deepEqual(
    browserFor('/x.html', 'linux', wsl, () => 'W:\\x.html')?.[1].at(-1),
    'W:\\x.html',
  );
  assert.deepEqual(browserFor('/x.html', 'linux', { DISPLAY: ':0' }), ['xdg-open', ['/x.html']]);
  for (const environment of [
    {},
    { DISPLAY: ':0', SSH_CONNECTION: 'toy' },
    { WSL_DISTRO_NAME: 'toy', DISPLAY: ':0' },
  ])
    assert.equal(browserFor('/x.html', 'linux', environment), null);
  // The program is missing, which is an answer and no error.
  assert.equal(
    await showPage(file, 'win32', { SystemRoot: join(import.meta.dirname, 'missing') }),
    false,
  );
});
