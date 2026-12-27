import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, renameSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { placesOf } from '../src/places.ts';
import { PROJECT_FILE, projectIdentity } from '../src/project-identity.ts';
import { commit, project, put, PULL } from './support/observe-outcome.ts';
import { git } from './support/observed.ts';
import { makeWorld, MODEL, type World } from './support/world.ts';

const at = (day: string) => '2026-' + day + 'T12:00:00Z';
const id = (n: number) => '0a1b2c3d-0000-4000-8000-00000000000' + n;
function stores(world: World, repository: string) {
  const folder = (name: string) => {
    const path = join(world.root, name);
    mkdirSync(path);
    return path;
  };
  const root = folder('reports'),
    claude = folder('projects'),
    codex = folder('threads');
  const observe = async (...more: string[]) => {
    const args = [
      'observe',
      '--repository',
      repository,
      '--root',
      root,
      '--claude-projects',
      claude,
      '--codex-home',
      codex,
      ...more,
    ];
    assert.equal(await run(args, world.host), 0, world.lines.at(-1));
    const { reportJson } = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(readFileSync(resolve(root, reportJson), 'utf8'));
    return report;
  };
  return { root, claude, codex, observe };
}

test('an archived job releases its still selected transcript for the next collection', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const { observe } = stores(world, repository);
  const worker = id(1);
  const named = join(world.root, worker);
  const step = {
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2030-01-02T02:00:10Z',
    model: MODEL,
    input_tokens: 100_000,
    cache_read_tokens: 0,
    output_tokens: 10_000,
  };
  put(join(named, '.system_generated', 'logs', 'transcript.jsonl'), JSON.stringify(step) + '\n');
  const work = JSON.parse(
    readFileSync(new URL('../../schema/test/fixtures/v2/work.json', import.meta.url), 'utf8'),
  );
  Object.assign(work, { job: id(9), conversation: worker });
  Object.assign(work.binding, {
    delivery: String(PULL),
    base: git(worktree, null, 'rev-parse', 'HEAD~2'),
    head: git(worktree, null, 'rev-parse', 'HEAD'),
  });
  const job = join(placesOf(world.home).routerResults, work.job);
  put(join(job, 'result.json'), JSON.stringify(work));
  put(join(job, PROJECT_FILE), JSON.stringify(await projectIdentity(process.platform, repository)));
  const read = async () =>
    (await observe('--antigravity-conversation', named)).figures.unattributed;
  assert.equal((await read()).valued, 0);
  assert.equal((await read()).valued, 0);
  renameSync(job, join(world.root, 'archive'));
  const released = await read();
  assert.equal(released.valued, 1);
  assert.ok(Number(released.maxUsd) > 0);
  assert.deepEqual(await read(), released);
});

function dated(t: TestContext) {
  const world = makeWorld(t, { config: null });
  const repo = realpathSync.native(world.repository);
  const base = commit(repo, at('06-10'), 'temrax.config.json', '{"schemaVersion":2}');
  git(repo, null, 'update-ref', 'refs/remotes/origin/main', base);
  return { world, repo, ...stores(world, repo) };
}

const fixture = (name: string) =>
  readFileSync(new URL('../../telemetry/test/fixtures/' + name, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const rows = (data: unknown[]) => data.map((line) => JSON.stringify(line)).join('\n') + '\n';
const source = (report: ObservationReport, adapter: string) =>
  report.run!.sources.find((s) => s.adapter === adapter)?.read;

test('a retained thread includes the child of an archived helper in either folder order', async (t) => {
  const { repo, observe, codex } = dated(t);
  const save = (
    n: number,
    parent: number | undefined,
    folder: string,
    first: string,
    last: string,
  ) => {
    const [meta, ...rest] = fixture('codex-rollout-0.171.0.jsonl');
    Object.assign(meta.payload, { id: id(n), cwd: repo });
    if (parent)
      meta.payload.source = {
        subagent: { thread_spawn: { parent_thread_id: id(parent), depth: 1 } },
      };
    const path = join(
      codex,
      folder,
      'rollout-' + at(first).slice(0, 19).replaceAll(':', '-') + '-' + id(n) + '.jsonl',
    );
    put(
      path,
      rows([
        { ...meta, timestamp: at(first) },
        ...rest.map((row) => ({ ...row, timestamp: at(last) })),
      ]),
    );
    utimesSync(path, new Date(at(last)), new Date(at(last)));
  };
  save(1, undefined, 'sessions', '05-20', '06-12');
  save(2, 1, 'archived_sessions', '05-21', '05-28');
  save(3, 2, 'sessions', '05-22', '05-23');
  assert.equal(source(await observe(), 'codex-rollout'), 3);
  assert.equal(source(await observe(), 'codex-rollout'), 3);
});

test('an external configuration does not take the setup date of the committed one', async (t) => {
  const { world, repo, observe, claude } = dated(t);
  const external = join(world.root, 'external');
  put(join(external, 'temrax.config.json'), '{"schemaVersion":2}\n');
  const datedRows = fixture('claude-transcript-2.1.334.jsonl');
  for (const [n, date] of ['03-01', '06-12'].entries()) {
    const time = at(date),
      sessionId = id(n + 1);
    const path = join(claude, repo.replace(/[^a-zA-Z0-9]/gu, '-'), sessionId + '.jsonl');
    put(path, rows(datedRows.map((row) => ({ ...row, sessionId, cwd: repo, timestamp: time }))));
    utimesSync(path, new Date(time), new Date(time));
  }
  assert.equal(source(await observe(), 'claude-transcript'), 1);
  assert.equal(source(await observe('--config-dir', external), 'claude-transcript'), 2);
});
