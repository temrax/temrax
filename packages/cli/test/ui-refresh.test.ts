// The file shown at startup and the completed refresh are two whole observations.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  const fixture = makeWorld(t);
  const world = { ...fixture, host: { ...fixture.host, canOpenPage: () => true } };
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
    const prior = dataOf(readFileSync(file, 'utf8'));
    assert.deepEqual(prior.cost, dataOf(first).cost);
    assert.equal(prior.collectedAt, dataOf(first).collectedAt);
    assert.ok('collectionStartedAt' in prior);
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
    const busy = dataOf(html());
    assert.equal(busy.journal.code, 'busy');
    assert.deepEqual(busy.cost, dataOf(first).cost);
    assert.match(world.output.stderr, /Another collection/i);
  } finally {
    lock.lease.release();
  }
});

test('a changed selection or a modified file never opens as a saved observation', async (t) => {
  const { world, args, last, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const opened: string[] = [];
  const showPage = async (file: string) => opened.push(readFileSync(file, 'utf8')) > 0;
  const terminal = () => ({ show() {}, ask: async () => null });
  const next = { ...world.host, terminal, showPage, now: () => new Date('2030-03-01T00:00:00Z') };
  assert.equal(await run([...args, '--stream', 'evaluation'], next), EXIT.passed);
  assert.deepEqual(opened, [html()]);
  writeFileSync(String(last().page), html() + '<p>not written by this command</p>');
  opened.length = 0;
  const later = { ...next, now: () => new Date('2030-03-02T00:00:00Z') };
  assert.equal(await run([...args, '--stream', 'evaluation'], later), EXIT.passed);
  assert.deepEqual(opened, [html()]);
  assert.ok(!html().includes('not written by this command'));
});

test('first use opens the finished page once, then an interrupted early view keeps its time', async (t) => {
  const { world, args, html, last } = projectPage(t);
  const shown: string[] = [];
  const showPage = async (file: string) => shown.push(readFileSync(file, 'utf8')) > 0;
  const terminal = () => ({ show() {}, ask: async () => null });
  const host = { ...world.host, terminal, showPage };
  assert.equal(await run(args, host), EXIT.passed);
  assert.deepEqual(shown, [html()]);
  assert.match(world.output.stderr, /No saved page for this version yet/);
  const complete = dataOf(html());
  const file = last().page;
  assert.equal(complete.journal.state, 'collected');
  await assert.rejects(
    ui(args.slice(1), {
      ...host,
      showPage: async (path) => {
        await showPage(path);
        throw new Error('interrupted');
      },
    }),
    /interrupted/,
  );
  assert.equal(shown.length, 2);
  assert.equal(html(), shown[1]);
  const prior = dataOf(html());
  assert.ok('collectionStartedAt' in prior);
  assert.ok(!('refreshing' in prior));
  assert.deepEqual(prior.cost, complete.cost);
  assert.equal(prior.generatedAt, complete.generatedAt);
  assert.equal(await run(args, host), EXIT.passed);
  assert.deepEqual(dataOf(shown[2]!).cost, complete.cost);
  assert.equal(dataOf(shown[2]!).generatedAt, complete.generatedAt);
  assert.equal(last().page, file);
  assert.ok(!('collectionStartedAt' in dataOf(html())));
  assert.equal(
    world.output.stderr.trimEnd().split('\n').at(-1),
    `Updated. Reload the page in your browser, or open this file: ${file}`,
  );
});

test('a journal alone is not a page, but the next call from an agent with a desktop opens early', async (t) => {
  const { world, args, last, html } = projectPage(t);
  assert.equal(await run(['observe', ...args.slice(1)], world.host), EXIT.passed);
  const at = last().staleness.collectedAt;
  const shown: string[] = [];
  const host = {
    ...world.host,
    showPage: async (file: string) => shown.push(readFileSync(file, 'utf8')) > 0,
  };
  const count = world.lines.length;
  assert.equal(await run(args, host), EXIT.passed);
  assert.equal(world.lines.length, count + 1);
  assert.equal(shown.length, 1);
  assert.equal(shown[0], html());
  assert.match(world.output.stderr, /No saved page for this version yet/);
  assert.equal(dataOf(html()).journal.state, 'collected');
  assert.notEqual(dataOf(html()).collectedAt, at);
  const previous = dataOf(html()).collectedAt;
  assert.equal(await run(args, host), EXIT.passed);
  assert.equal(dataOf(shown[1]!).collectedAt, previous);
  assert.ok('collectionStartedAt' in dataOf(shown[1]!));
  assert.equal(world.lines.length, count + 2);
});

test(
  'without a desktop the browser helper receives only a finished page',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { world, args, html, last } = projectPage(t);
    assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
    const saved = html();
    const { canOpenPage: _mock, ...host } = world.host;
    let attempts = 0;
    const showPage = async (file: string) => {
      attempts++;
      const shown = readFileSync(file, 'utf8');
      assert.notEqual(shown, saved);
      assert.ok(!('collectionStartedAt' in dataOf(shown)));
      assert.equal(dataOf(shown).journal.state, 'collected');
      return false;
    };
    assert.equal(await run(args, { ...host, showPage }), EXIT.passed);
    assert.equal(attempts, 1);
    assert.equal(last().opened, false);
  },
);

test('a remote call or CI writes a finished page without an early browser', async (t) => {
  const { world, args, last, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  for (const remote of [{ SSH_TTY: 'toy' }, { CI: 'true' }]) {
    const host = {
      ...world.host,
      environment: { ...world.host.environment, ...remote },
      showPage: async () => assert.fail('no desktop'),
    };
    assert.equal(await run(args, host), EXIT.passed);
    assert.equal(last().opened, false);
    assert.equal(last().journal, 'collected');
    assert.ok(!('collectionStartedAt' in dataOf(html())));
  }
});

test(
  'Ctrl+C after opening leaves dated figures and the next call succeeds',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { world, args, html } = projectPage(t);
    assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
    const before = dataOf(html());
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { processHost } from '${new URL('../src/host.ts', import.meta.url).href}';
    import { ui } from '${new URL('../src/ui.ts', import.meta.url).href}';
    await ui(process.argv.slice(1), {
      ...processHost(),
      canOpenPage: () => true,
      showPage: async () => {
        process.kill(process.pid, 'SIGINT');
        return true;
      },
    });
  `,
        '--',
        ...args.slice(1),
      ],
      {
        cwd: world.root,
        env: { ...world.host.environment, HOME: world.home },
        encoding: 'utf8',
      },
    );
    assert.equal(child.signal, 'SIGINT', child.stderr);
    assert.equal(child.stdout, '');
    const stopped = dataOf(html());
    assert.ok('collectionStartedAt' in stopped);
    assert.ok(!('refreshing' in stopped));
    assert.deepEqual(stopped.cost, before.cost);
    assert.equal(stopped.collectedAt, before.collectedAt);
    assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
    assert.ok(!('collectionStartedAt' in dataOf(html())));
  },
);

test('two calls can share the same file while one of them is busy', async (t) => {
  const { world, args, project, last, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const page = last().page;
  const old = dataOf(html());
  let first = 0;
  const showPage = async (path: string) => {
    assert.equal(path, page);
    first++;
    const stream = join(project.store, '.temrax', 'observation', 'operational');
    const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
    assert.equal(held.status, 'acquired');
    try {
      const other = { ...world.host, showPage: async (second: string) => second === page };
      assert.equal(await run(args, other), EXIT.passed);
      assert.deepEqual([last().opened, last().page, last().code], [true, page, 'busy']);
      assert.equal(dataOf(html()).collectedAt, old.collectedAt);
      assert.doesNotMatch(world.output.stderr, /Updated\./);
      assert.equal(
        world.output.stderr.trimEnd().split('\n').at(-1),
        `Reload the page for details, or open this file: ${page}`,
      );
    } finally {
      held.lease.release();
    }
    return true;
  };
  assert.equal(await run(args, { ...world.host, showPage }), EXIT.passed);
  assert.deepEqual([first, last().page, last().journal], [1, page, 'collected']);
  assert.notEqual(dataOf(html()).collectedAt, old.collectedAt);
});

test('a busy call leaves a success published since its own start untouched', async (t) => {
  const { world, args, project, last, html } = projectPage(t);
  const files = [...args, '--no-open'];
  assert.equal(await run(files, world.host), EXIT.passed);
  const earlier = html();
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  let finished = '';
  const showPage = async () => {
    assert.equal(await run(files, world.host), EXIT.passed);
    assert.equal(last().journal, 'collected');
    finished = html();
    const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
    assert.equal(held.status, 'acquired');
    t.after(() => held.lease.release());
    return true;
  };
  assert.equal(await run(args, { ...world.host, showPage }), EXIT.passed);
  assert.equal(last().code, 'busy');
  assert.ok(finished && finished !== earlier);
  assert.equal(dataOf(html()).journal.state, 'collected');
  assert.ok(html() === finished);
  assert.match(world.output.stderr, /another call.*newer figures/iu);
});

test('a retry opens the saved figures without the previous busy notice', async (t) => {
  const { world, args, project, html } = projectPage(t);
  const files = [...args, '--no-open'];
  assert.equal(await run(files, world.host), EXIT.passed);
  const old = dataOf(html());
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  const attempt = '2031-01-02T03:04:00.000Z';
  try {
    assert.equal(await run(files, { ...world.host, now: () => new Date(attempt) }), EXIT.passed);
    assert.equal(dataOf(html()).journal.code, 'busy');
  } finally {
    held.lease.release();
  }
  const failed = dataOf(html());
  const page = JSON.parse(world.lines.at(-1)!).page;
  const saved = await lastPage(
    world.host,
    {
      repository: project.repository,
      folder: basename(page, '.html'),
      account: async () => undefined,
    },
    args.slice(1),
  );
  assert.ok(saved);
  const { overview, full } = saved.live();
  assert.deepEqual(overview.journal, old.journal);
  const restored = JSON.parse(full.toString('utf8'));
  assert.deepEqual(restored.journal, old.journal);
  assert.deepEqual(restored.cost, old.cost);
  assert.equal(restored.collectedAt, old.collectedAt);
  let opened = false;
  const showPage = async (path: string) => {
    const early = dataOf(readFileSync(path, 'utf8'));
    assert.ok('collectionStartedAt' in early);
    assert.deepEqual(early.cost, old.cost);
    assert.deepEqual(early.journal, old.journal);
    opened = true;
    return true;
  };
  assert.equal(await run(args, { ...world.host, showPage }), EXIT.passed);
  assert.ok(opened);
  assert.equal(failed.generatedAt, attempt);
  assert.equal(failed.collectedAt, old.collectedAt);
});

test('two busy reports without a successful collection cannot date the figures', async (t) => {
  const { world, args, project, html, last } = projectPage(t);
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  mkdirSync(stream, { recursive: true, mode: 0o700 });
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  try {
    for (const day of ['01', '02']) {
      const now = () => new Date(`2031-01-${day}T03:04:00Z`);
      assert.equal(await run([...args, '--no-open'], { ...world.host, now }), EXIT.passed);
      assert.equal(last().code, 'busy');
      const data = dataOf(html());
      assert.equal(data.collectedAt, null);
      assert.equal(data.journal.lastCollection, null);
    }
  } finally {
    held.lease.release();
  }
});

test('a busy report cannot replace the date of a successful observation without a saved file', async (t) => {
  const { world, args, project, html, last } = projectPage(t);
  const observe = ['observe', ...args.slice(1)];
  assert.equal(await run(observe, world.host), EXIT.passed);
  const at = last().staleness.collectedAt;
  assert.ok(at);
  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.equal(held.status, 'acquired');
  try {
    assert.notEqual(await run(observe, world.host), EXIT.passed);
    assert.equal(last().collect, 'busy');
    assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
    assert.equal(last().code, 'busy');
    assert.equal(dataOf(html()).collectedAt, at);
  } finally {
    held.lease.release();
  }
});

test('a changed Git configuration keeps the full file and a later success refreshes the status tab', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  const files = [...args, '--no-open'];
  assert.equal(await run(files, world.host), EXIT.passed);
  const complete = last().page;
  const original = html();
  const repo = project.repository;
  git(repo, null, 'config', 'branch.topic.remote', 'origin');
  const config = join(repo, 'temrax.config.json');
  const valid = readFileSync(config);
  const commit = (text: string | Buffer, title: string) => {
    writeFileSync(config, text);
    git(repo, null, 'add', '--', 'temrax.config.json');
    git(repo, '2030-02-03T00:00:00Z', 'commit', '-m', title);
  };
  commit('{"schemaVersion":13}\n', 'Unreadable configuration');
  assert.equal(await run(files, world.host), EXIT.passed);
  assert.equal(last().code, 'config_refused');
  const status = last().page;
  assert.match(status, /\.status\.html$/u);
  assert.ok(readFileSync(complete, 'utf8') === original);
  assert.equal(dataOf(html()).journal.code, 'config_refused');
  commit(valid, 'Restore configuration');
  for (const day of ['03', '04']) {
    const now = () => new Date(`2031-01-${day}T03:04:00Z`);
    assert.equal(await run(files, { ...world.host, now }), EXIT.passed);
    assert.equal(last().page, complete);
    assert.equal(last().journal, 'collected');
    assert.ok(readFileSync(status, 'utf8') === html());
  }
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

test('a bad configuration reaches the UI report, page and console without its values', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  writeFileSync(
    join(project.repository, 'temrax.config.json'),
    '{"schemaVersion":11,"operation":{"mode":"private-text"}}',
  );
  git(project.repository, null, 'add', '--', 'temrax.config.json');
  git(project.repository, '2030-02-03T00:00:00Z', 'commit', '-m', 'Invalid mode');
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const answer = last();
  assert.deepEqual(
    [answer.journal, answer.code, answer.place],
    ['unreadable', 'config_refused', 'operation.mode'],
  );
  const { journal } = dataOf(html());
  assert.equal(journal.place, answer.place);
  for (const message of [answer.message, journal.message!, world.output.stderr]) {
    assert.match(message, /operation\.mode must be one of single-user, team/u);
    assert.doesNotMatch(message, /private-text/u);
  }
});

test('an unreadable project cannot erase the complete file on a file-only call', async (t) => {
  const { world, project, args, last, html } = projectPage(t);
  const files = [...args, '--no-open'];
  assert.equal(await run(files, world.host), EXIT.passed);
  const original = html();
  writeFileSync(join(project.repository, 'temrax.config.json'), '{"schemaVersion":13}\n');
  git(project.repository, null, 'add', '--', 'temrax.config.json');
  git(project.repository, '2030-02-03T00:00:00Z', 'commit', '-m', 'Unreadable configuration');
  assert.equal(await run(files, world.host), EXIT.passed);
  assert.equal(last().journal, 'unreadable');
  assert.equal(last().code, 'config_refused');
  const page = dataOf(html());
  assert.deepEqual(page.cost, dataOf(original).cost);
  assert.equal(page.collectedAt, dataOf(original).collectedAt);
  assert.equal(page.journal.code, 'config_refused');
  assert.match(page.journal.message!, /unsupported_version/);
  assert.match(world.output.stderr, /unsupported_version/);
  assert.notDeepEqual(page.agents, dataOf(original).agents);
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
  const file = readFileSync(original.page, 'utf8');
  const failed = {
    ...data,
    journal: {
      ...data.journal,
      state: 'unreadable' as const,
      code: 'config_refused',
      message: 'Unsupported project configuration.',
    },
  };
  const status = await publishPage(world.host, address, [], 'two', failed, previous);
  assert.match(status.page, /\.status\.html$/u);
  assert.ok(readFileSync(original.page, 'utf8') === file);
  const notice = readFileSync(status.page, 'utf8');
  assert.ok(!notice.includes('TOY.1'));
  assert.deepEqual(dataOf(notice).journal, failed.journal);
  await publishPage(world.host, address, [], 'one', data, null);
  assert.throws(() => readFileSync(status.page), { code: 'ENOENT' });
  assert.ok(file.includes('"outcomeCount":1'));
  writeFileSync(original.page, file.replace('"outcomeCount":1', '"outcomeCount":8'));
  assert.equal(await read('one'), null);
  assert.ok(file.includes('TOY.1'));
  writeFileSync(original.page, file.replaceAll('TOY.1', 'TOY.2'));
  assert.equal(await read('one'), null);
});

test('a busy writer finishing last cannot restore an older observation', async (t) => {
  const { world, project, args, html } = projectPage(t);
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const { saved: _stamp, ...data } = dataOf(html()) as FilePage;
  const address = {
    folder: 'example',
    repository: project.repository,
    account: async () => undefined,
  };
  const first = { ...data, collectedAt: '2030-02-03T10:00:00Z' };
  const newer = { ...data, collectedAt: '2030-02-03T11:00:00Z' };
  await publishPage(world.host, address, [], undefined, first, null);
  const previous = await lastPage(world.host, address, []);
  assert.ok(previous);
  const busy = { ...first, journal: { ...data.journal, state: 'stored' as const, code: 'busy' } };
  await publishPage(world.host, address, [], undefined, newer, previous);
  const finished = await publishPage(world.host, address, [], undefined, busy, previous);
  assert.equal(dataOf(readFileSync(finished.page, 'utf8')).collectedAt, newer.collectedAt);
  assert.equal(dataOf(readFileSync(finished.page, 'utf8')).journal.code, null);
  assert.equal((await lastPage(world.host, address, []))?.at, newer.collectedAt);
});

test('a refused team configuration still shows the actual cause over the matching figures', async (t) => {
  const world = makeWorld(t);
  const evidence = { date: '2026-01-01', evidence: 'check', decision: 'decision' };
  const project = observed(world, {
    schemaVersion: 7,
    operation: { mode: 'team' },
    delivery: { stages: [{ component: 'queue-gate', stage: 'required', ...evidence }] },
    mergeGovernance: { approvers: ['toy-owner'] },
  });
  const repo = project.repository;
  git(repo, null, 'config', 'temrax.account', 'toy-owner');
  const args = [
    'ui',
    '--repository',
    repo,
    '--main',
    MAIN,
    '--root',
    project.store,
    '--delivery-pattern',
    PATTERN,
  ];
  const page = () => dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  assert.equal(await run([...args, '--no-open'], world.host), EXIT.passed);
  const old = page();
  assert.ok(old.cost);
  writeFileSync(join(repo, 'temrax.config.json'), '{"schemaVersion":13}\n');
  git(repo, null, 'add', '--', 'temrax.config.json');
  git(repo, '2030-02-03T00:00:00Z', 'commit', '-m', 'Unreadable configuration');
  for (const flags of [[], ['--no-open']]) {
    const host = { ...world.host, showPage: async () => true, canOpenPage: () => true };
    assert.equal(await run([...args, ...flags], host), EXIT.passed);
    assert.equal(page().journal.code, 'config_refused');
    assert.match(page().journal.message!, /unsupported_version/);
    assert.deepEqual(page().cost, old.cost);
    assert.equal(page().collectedAt, old.collectedAt);
  }

  // The account changes after the early handoff but before the project opens.
  let original = '';
  let opened = '';
  const showPage = async (file: string) => {
    opened = file;
    original = readFileSync(file, 'utf8');
    git(repo, null, 'config', 'temrax.account', 'other-account');
    return true;
  };
  world.output.stderr = '';
  const before = world.lines.length;
  const desktop = { ...world.host, showPage, canOpenPage: () => true };
  assert.equal(await run(args, desktop), EXIT.passed);
  assert.equal(world.lines.length, before + 1);
  assert.ok(original.includes('TOY.1'));
  assert.ok(readFileSync(opened, 'utf8') === original);
  const result = JSON.parse(world.lines.at(-1)!);
  assert.equal(result.code, 'config_refused');
  assert.match(result.page, /\.status\.html$/u);
  assert.equal(page().journal.code, 'config_refused');
  assert.match(page().journal.message!, /unsupported_version/);
  assert.match(world.output.stderr, /unsupported_version/);
  assert.ok(world.output.stderr.includes(result.page));
  for (const output of [
    readFileSync(result.page, 'utf8'),
    world.output.stderr,
    world.lines.at(-1)!,
  ])
    assert.doesNotMatch(output, /toy-owner|TOY\.1/u);
});
