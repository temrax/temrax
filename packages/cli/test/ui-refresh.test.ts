// The file shown at startup and the completed refresh are two whole observations.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { FilePage } from '../src/ui/page.ts';
import { lastPage, publishPage } from '../src/ui/last-page.ts';
import { ui } from '../src/ui.ts';
import { acquireLock } from '@temrax/observer';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PATTERN } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { makeWorld } from './support/world.ts';

function projectPage(t: TestContext) {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  const args = [
    'ui',
    '--repository',
    project.repository,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
  ];
  const last = () => JSON.parse(world.lines.at(-1)!);
  const html = () => readFileSync(String(last().page), 'utf8');
  return { world, project, args, last, html };
}

test('a file-only refresh is complete when the command returns and never opens a tab', async (t) => {
  const { world, args, last, html } = projectPage(t);
  const showPage = async () => assert.fail('opened a tab with --no-open');
  const refresh = async (at: string) => {
    const host = { ...world.host, now: () => new Date(at), showPage };
    assert.equal(await run([...args, '--no-open'], host), EXIT.passed);
    assert.deepEqual([last().opened, last().journal], [false, 'collected']);
    const saved = html();
    const page = dataOf(saved);
    assert.equal(saved.match(/<script type="application\/json"/gu)?.length, 1);
    assert.deepEqual(
      JSON.parse(/<script type="application\/json"[^>]*>(.*?)<\/script>/su.exec(saved)![1]!),
      page,
    );
    assert.equal(page.generatedAt, at);
    return page;
  };
  const first = await refresh('2030-02-01T00:00:00.000Z');
  const second = await refresh('2030-02-02T00:00:00.000Z');
  assert.deepEqual(
    first.cost?.outcomes.map((item) => item.id),
    ['TOY.1'],
  );
  assert.deepEqual(second.cost, first.cost);
});

test('the last complete page opens before collection and the replacement matches a fresh page', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  const initial = { ...world.host, now: () => new Date('2030-02-01T00:00:00Z') };
  assert.equal(await run([...args, '--no-open'], initial), EXIT.passed);
  const first = html();
  const path = last().page;
  let opened = 0;
  const showPage = async (file: string) => {
    opened++;
    assert.equal(file, path);
    assert.equal(readFileSync(file, 'utf8'), first);
    // Only a collection begun after the browser handoff can see this landing.
    git(
      project.repository,
      '2030-02-02T12:00:00Z',
      'commit',
      '--allow-empty',
      '-m',
      'TOY.2 Second (#12)',
    );
    return true;
  };
  const current = { ...world.host, now: () => new Date('2030-02-03T00:00:00Z') };
  assert.equal(await run(args, { ...current, showPage }), EXIT.passed);
  assert.deepEqual([opened, last().opened, last().page], [1, true, path]);
  const refreshed = dataOf(html());
  assert.deepEqual(refreshed.cost?.outcomes.map((o) => o.id).sort(), ['TOY.1', 'TOY.2']);
  assert.equal(refreshed.generatedAt, current.now().toISOString());
  assert.equal(await run([...args, '--no-open'], current), EXIT.passed);
  assert.deepEqual(dataOf(html()).cost, refreshed.cost);
});

test('a busy collection leaves the complete page intact and reports its own status', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const first = html();
  const page = String(last().page);
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const lock = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(lock.status, 'acquired');
  try {
    assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
    assert.equal(last().code, 'busy');
    assert.equal(last().journal, 'stored');
    assert.equal(last().page, page);
    assert.equal(readFileSync(page, 'utf8'), first);
  } finally {
    lock.lease.release();
  }
});

test('a changed selection or a modified file never opens as a saved observation', async (t) => {
  const { world, args, last, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const opened: string[] = [];
  const showPage = async (file: string) => opened.push(readFileSync(file, 'utf8')) > 0;
  const next = { ...world.host, showPage, now: () => new Date('2030-03-01T00:00:00Z') };
  assert.equal(await run([...args, '--stream', 'evaluation'], next), EXIT.passed);
  assert.deepEqual(opened, [html()]);
  writeFileSync(String(last().page), html() + '<p>not written by this command</p>');
  opened.length = 0;
  const later = { ...next, now: () => new Date('2030-03-02T00:00:00Z') };
  assert.equal(await run([...args, '--stream', 'evaluation'], later), EXIT.passed);
  assert.deepEqual(opened, [html()]);
  assert.ok(!html().includes('not written by this command'));
});

test('an interactive first call shows the loading notice and later calls keep the old figures and time while pending', async (t) => {
  const { world, args, html, last } = projectPage(t);
  const shown: string[] = [];
  const showPage = async (file: string) => shown.push(readFileSync(file, 'utf8')) > 0;
  const terminal = () => ({ show() {}, ask: async () => null });
  const host = { ...world.host, terminal, showPage };
  assert.equal(await run(args, host), EXIT.passed);
  const first = dataOf(shown[0]!);
  assert.equal(first.journal.state, 'loading');
  assert.equal(first.cost, null);
  const complete = dataOf(html());
  const file = last().page;
  assert.equal(complete.journal.state, 'collected');
  assert.equal(await run(args, host), EXIT.passed);
  assert.equal(shown.length, 2);
  const pending = dataOf(shown[1]!);
  assert.ok('refreshing' in pending);
  assert.deepEqual(pending.cost, complete.cost);
  assert.equal(pending.generatedAt, complete.generatedAt);
  assert.equal(last().page, file);
  assert.ok(!('refreshing' in dataOf(html())));
  // An interrupted command left its last complete observation with the pending notice.
  writeFileSync(file, shown[1]!);
  assert.equal(await run(args, host), EXIT.passed);
  assert.deepEqual(dataOf(shown[2]!).cost, complete.cost);
  assert.equal(dataOf(shown[2]!).generatedAt, complete.generatedAt);
  assert.ok(!('refreshing' in dataOf(html())));
});

test('a killed first collection can start again with its notice visible', async (t) => {
  const { world, args, html, last } = projectPage(t);
  const shown: string[] = [];
  const host = {
    ...world.host,
    terminal: () => ({ show() {}, ask: async () => null }),
    showPage: async (file: string) => shown.push(readFileSync(file, 'utf8')) > 0,
  };
  assert.equal(await run(args, host), EXIT.passed);
  const file = last().page;
  writeFileSync(file, shown[0]!);
  assert.equal(await run(args, host), EXIT.passed);
  assert.equal(dataOf(shown[1]!).journal.state, 'loading');
  assert.equal(dataOf(html()).journal.state, 'collected');
  assert.equal(file, last().page);
});

test('a later report does not advance the time of the figures in a busy tab', async (t) => {
  const { world, project, args, html, last } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const old = dataOf(html());
  assert.ok(old.collectedAt);
  assert.equal(await run(['observe', ...args.slice(1)], world.host), EXIT.passed);
  const later = last().staleness.collectedAt;
  assert.notEqual(later, old.collectedAt);
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const lock = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(lock.status, 'acquired');
  try {
    const host = {
      ...world.host,
      terminal: () => ({ show() {}, ask: async () => null }),
      showPage: async () => true,
    };
    assert.equal(await run(args, host), EXIT.passed);
    const page = dataOf(html());
    assert.equal(page.journal.code, 'busy');
    assert.equal(page.journal.lastCollection, old.collectedAt);
    assert.equal(page.collectedAt, old.collectedAt);
    assert.deepEqual(page.cost, old.cost);
  } finally {
    lock.lease.release();
  }
});

test('file reader callbacks deliver the previous and fresh observation without opening a browser', async (t) => {
  const { world, args, html } = projectPage(t);
  const files = [...args.slice(1), '--no-open'];
  const phases: string[] = [];
  const host = { ...world.host, showPage: async () => assert.fail('unexpected browser') };
  const read = () =>
    ui(files, host, ({ page, data }, phase) => {
      phases.push(phase);
      assert.equal(data.journal.state, 'collected');
      assert.deepEqual(dataOf(readFileSync(page, 'utf8')).cost, data.cost);
    });
  assert.equal(await read(), EXIT.passed);
  assert.deepEqual(phases, ['fresh']);
  const old = dataOf(html()).collectedAt;
  assert.equal(await read(), EXIT.passed);
  assert.deepEqual(phases, ['fresh', 'prior', 'fresh']);
  assert.notEqual(old, dataOf(html()).collectedAt);
});

test('the page keeps an unknown collection time open and ages a known observation in the tab', () => {
  const script = readFileSync(new URL('../src/ui/page/page.js', import.meta.url), 'utf8');
  const at = '2030-02-03T01:10:00.000Z';
  const clock = (lastCollection: string | null, protocol = 'file:') => {
    let now = Date.parse(at);
    let tick = () => {};
    const status = { textContent: '' };
    const node = {
      dataset: {},
      addEventListener() {},
      replaceChildren() {},
      setAttribute() {},
      querySelector: () => null,
    };
    const document = { documentElement: node, getElementById: () => node };
    runInNewContext(script, {
      document,
      DATA: {
        project: { name: 'Test' },
        journal: { state: 'stored', lastCollection },
        generatedAt: at,
        cost: {},
      },
      addEventListener() {},
      location: { hash: '', protocol },
      URLSearchParams,
      AREAS: [{ title: 'Test' }],
      drawArea: () => [],
      h: (_tag: string, attrs: { role?: string }) => (attrs.role === 'status' ? status : node),
      Date: { parse: Date.parse, now: () => now },
      utc: (s: string) => s,
      plural: (n: number) => String(n) + ' minutes',
      setTimeout: (run: () => void) => {
        tick = run;
      },
    });
    return {
      status,
      advance: () => {
        now += 3_600_000;
        tick();
      },
    };
  };
  assert.match(clock(null).status.textContent, /Collection time unknown/);
  const live = clock(at, 'http:');
  live.advance();
  assert.equal(live.status.textContent, '');
  const known = clock(at);
  assert.match(known.status.textContent, /0 minutes ago/);
  known.advance();
  assert.match(known.status.textContent, /60 minutes ago/);
});

test('an unreadable project cannot erase the complete file on a file-only call', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  const files = [...args, '--no-open'];
  assert.equal(await run(files, world.host), EXIT.passed);
  const original = html();
  writeFileSync(join(project.repository, 'temrax.config.json'), '{"schemaVersion":12}\n');
  git(project.repository, null, 'add', '--', 'temrax.config.json');
  git(project.repository, '2030-02-03T00:00:00Z', 'commit', '-m', 'Unreadable configuration');
  assert.equal(await run(files, world.host), EXIT.passed);
  assert.equal(last().journal, 'unreadable');
  assert.equal(last().code, 'config_refused');
  assert.equal(html(), original);
});

test('an earlier team observation cannot be reused for another account or another checkout', async (t) => {
  const { world, project, args, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const { saved: _stamp, ...data } = dataOf(html()) as FilePage;
  const address = { folder: 'example', repository: project.repository };
  const original = await publishPage(world.host, address, [], 'one', data, null);
  const read = (account: string | null, repository = project.repository) =>
    lastPage(world.host, { ...address, repository, account: async () => account }, []);
  const previous = await read('one');
  assert.ok(previous);
  assert.equal(await read('two'), null);
  assert.equal(await read(null), null);
  assert.equal(await read('one', project.worktree), null);
  const failed = { ...data, journal: { ...data.journal, state: 'unreadable' as const } };
  await assert.rejects(
    publishPage(world.host, address, [], 'two', failed, previous),
    /account changed/,
  );
  const file = readFileSync(original.page, 'utf8');
  assert.ok(file.includes('"outcomeCount":1'));
  writeFileSync(original.page, file.replace('"outcomeCount":1', '"outcomeCount":8'));
  assert.equal(await read('one'), null);
  assert.ok(file.includes('TOY.1'));
  writeFileSync(original.page, file.replaceAll('TOY.1', 'TOY.2'));
  assert.equal(await read('one'), null);
});
