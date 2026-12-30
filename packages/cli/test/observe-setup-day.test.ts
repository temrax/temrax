// What was before Temrax is not read, and no amount of a change changes by that. Every name, date
// and value is invented.
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, readFileSync, realpathSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commit, costsOf, decisionText, put } from './support/observe-outcome.ts';
import { git } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { store } from './support/timing-pull.ts';
import { makeWorld, MODEL } from './support/world.ts';

const at = (day: string) => `2026-${day}T10:00:00Z`;
const id = (digit: number) => `5e6f7a8b-0000-4000-8000-00000000000${digit}`;
const fixture = (name: string) =>
  readFileSync(new URL(`../../telemetry/test/fixtures/${name}`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

/** The project got Temrax on 10 June. Its first change began on 12 June and landed on 13 June. */
function project(t: TestContext) {
  const world = makeWorld(t);
  const repository = join(world.root, 'project');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  commit(repository, at('01-05'), 'README.md', 'Start');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, null, 'add', '--', 'temrax.config.json');
  const base = commit(repository, at('06-10'), 'notes.md', 'Set up');
  const worktree = join(world.root, 'change');
  git(repository, at('06-12'), 'worktree', 'add', '--quiet', '-b', 'fix/total', worktree);
  const head = commit(worktree, at('06-12'), 'total.txt', 'Fix the total');
  const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: 3, base, head, tree };
  store(repository, 'decisions', [decisionText('tests', subject)], at('06-13'));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);

  const files = new Map<string, string>();
  /** A file that was last written on this day. */
  const keep = (file: string, day: string, rows: readonly unknown[]) => {
    files.set(put(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`), day);
  };
  const folderOf = (cwd: string) =>
    join(world.home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/gu, '-'));
  /** Answers of Claude Code on these days, each of them for one cent. */
  const claude = (cwd: string, session: string, days: readonly string[], file = '') => {
    const [question, answer] = fixture('claude-transcript-2.1.334.jsonl');
    const rows = days.flatMap((day, index) => {
      const row = structuredClone(answer);
      const from = { sessionId: session, cwd, timestamp: at(day) };
      const name = `${session}-${file}-${index}`;
      Object.assign(row, from, { requestId: name });
      Object.assign(row.message, { id: name, model: MODEL });
      const text = JSON.stringify(row, (key, value) =>
        typeof value === 'number' ? (key === 'output_tokens' ? 20_000 : 0) : value,
      );
      return [{ ...question, ...from }, JSON.parse(text)];
    });
    const path = file === '' ? `${session}.jsonl` : join(session, 'subagents', `${file}.jsonl`);
    keep(join(folderOf(cwd), path), days.at(-1)!, rows);
  };
  /** A thread of Codex from its first day to its last one, called by another one or by the user. */
  const codex = (cwd: string, thread: string, days: readonly [string, string], parent?: string) => {
    const [meta, ...rest] = fixture('codex-rollout-0.171.0.jsonl');
    const source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
    Object.assign(meta.payload, { id: thread, cwd }, parent === undefined ? {} : { source });
    const [from, to] = days.map(at);
    const rows = [{ ...meta, timestamp: from }, ...rest.map((row) => ({ ...row, timestamp: to }))];
    const name = `rollout-${from!.replaceAll(':', '-').slice(0, 19)}-${thread}.jsonl`;
    const folder = join(world.home, '.codex', 'sessions', ...from!.slice(0, 10).split('-'));
    keep(join(folder, name), days[1], rows);
    return join(folder, name);
  };
  const written = (real: boolean) => {
    for (const [file, day] of files) {
      const time = real ? new Date(at(day)) : new Date();
      utimesSync(file, time, time);
    }
  };
  const main = realpathSync.native(repository);
  const own = realpathSync.native(worktree);
  let roots = 0;
  const root = () => {
    const folder = join(world.root, `root-${roots++}`);
    mkdirSync(folder);
    return folder;
  };
  const observe = async (folder: string) => {
    const args = ['observe', '--repository', repository, '--root', folder];
    assert.equal(await run(args, world.host), EXIT.passed);
    const { reportJson } = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(readFileSync(resolve(folder, reportJson), 'utf8'));
    const sources = Object.fromEntries(
      report.run!.sources.map(({ adapter, read, refused }) => [adapter, [read, refused]]),
    );
    return {
      costs: costsOf(report) as Readonly<Record<string, readonly number[]>> & { none: number },
      claude: sources['claude-transcript'],
      codex: sources['codex-rollout'],
    };
  };
  const page = async (folder: string, host = world.host) => {
    const args = ['ui', '--no-open', '--repository', repository, '--root', folder];
    assert.equal(await run(args, host), EXIT.passed);
    return dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  };
  return { world, main, own, claude, codex, written, root, observe, page };
}

test('a session that ended before the setup is not read, and every amount of the change stays', async (t) => {
  const { main, own, claude, codex, written, root, observe, page } = project(t);
  // The year before Temrax.
  claude(main, id(1), ['02-01', '03-01']);
  const early = codex(main, id(2), ['04-01', '04-02']);
  // The session that made the change planned it before the setup. It goes on, so all of it counts, with
  // the helper that ended before.
  claude(own, id(3), ['06-05', '06-12']);
  claude(own, id(3), ['06-06'], 'agent-one');
  // A thread that goes on, too, its helper that ended before, and one of a thread that nobody reads.
  codex(own, id(4), ['05-20', '06-12']);
  codex(own, id(5), ['05-21', '05-22'], id(4));
  codex(own, id(6), ['05-23', '05-24'], id(7));

  written(false);
  const everything = await observe(root());
  assert.deepEqual(
    [everything.claude, everything.codex],
    [
      [3, 0],
      [4, 0],
    ],
  );
  assert.ok(everything.costs['3']![0]! > 0 && everything.costs.none > 0);

  written(true);
  // Whoever opens a file with a second name refuses it. Nobody opens this one.
  linkSync(early, `${early}.second`);
  const folder = root();
  const since = await observe(folder);
  assert.deepEqual(
    [since.claude, since.codex],
    [
      [2, 0],
      [2, 0],
    ],
  );
  assert.deepEqual(since.costs['3'], everything.costs['3']);
  assert.ok(since.costs.none < everything.costs.none);

  const { cost } = await page(folder);
  assert.deepEqual(cost!.setup, {
    setUpAt: '2026-06-10T10:00:00.000Z',
    since: '2026-06-09T10:00:00.000Z',
  });
  assert.deepEqual(
    cost!.outcomes.map(({ id: name, begunBefore }) => [name, begunBefore]),
    [['3', true]],
  );
});

test('what the journal holds already stays, and nothing is said where nothing was left out', async (t) => {
  const { main, own, claude, written, root, observe, page } = project(t);
  claude(own, id(3), ['06-12']);
  written(true);
  const alone = await page(root());
  assert.equal(alone.cost!.setup, null);
  assert.equal(alone.cost!.outcomes[0]!.begunBefore, false);

  claude(main, id(1), ['02-01', '03-01']);
  written(false);
  const folder = root();
  const before = await observe(folder);
  assert.deepEqual(before.claude, [2, 0]);
  written(true);
  const after = await observe(folder);
  assert.deepEqual(after, { ...before, claude: [1, 0] });
});

test('a first reading says so at once, and a long one says now and then that it goes on', async (t) => {
  const { world, own, claude, written, root, page } = project(t);
  claude(own, id(3), ['06-12']);
  written(true);
  const folder = root();
  const said = async (seconds: number) => {
    let clock = Date.parse('2026-07-01T00:00:00Z');
    const before = world.output.stderr.length;
    const host = { ...world.host, now: () => new Date((clock += seconds * 1000)) };
    await page(folder, host);
    return world.output.stderr.slice(before).trimEnd().split('\n');
  };
  const [first, ...rest] = await said(11);
  assert.equal(
    first,
    'No saved page for this version yet. This can take a while once, later pages open at once.',
  );
  assert.match(rest[0]!, /^Still reading the sessions of this project: 1 files? so far\.$/u);
  const stored = rest.filter((line) => line.startsWith('Still storing what was read: '));
  assert.equal(stored[0], `Still storing what was read: 0 of ${stored.length}.`);
  // Each record is read again, and removed at the end.
  const sorting = rest.filter((line) => line === 'Still sorting what was stored by change.');
  assert.equal(sorting.length, 2 * stored.length);
  assert.match(rest.at(-1)!, /^Open this file in your browser: /u);
  // The next one is no first one, and a quick one has nothing to say.
  assert.equal((await said(0)).length, 1);
});
