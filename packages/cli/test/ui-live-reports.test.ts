import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { LiveCollection } from '../src/ui/live-inputs.ts';
import { MAIN, PATTERN, observed, git } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

test('automatic readings retain one final report with the figures of an ordinary collection', async (t) => {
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
  let folder = '';
  let at = Date.parse('2030-01-04T00:00:00Z');
  const { host } = world;
  const live: LiveCollection = {
    enter() {},
    working() {},
    leave() {},
    warn() {},
    beforeRead(_repository, stream) {
      folder = join(stream, 'reports');
    },
  };
  const collect = async (liveCollection: LiveCollection) => {
    at += 60_000;
    assert.equal(await run(['ui', ...args, '--no-open'], { ...host, liveCollection }), 0);
    assert.equal(JSON.parse(world.lines.at(-1)!).journal, 'collected');
  };
  const reports = () =>
    readdirSync(folder)
      .sort()
      .map((name) => ({
        name,
        size: statSync(join(folder, name)).size,
      }));
  await collect(live);
  const first = reports();
  assert.equal(first.length, 2);
  const pending: (() => Promise<unknown>)[] = [];
  for (const id of [2, 3]) {
    git(
      repository,
      new Date(at).toISOString(),
      'commit',
      '--allow-empty',
      '-m',
      `TOY.${id} Ship (#1${id})`,
    );
    await collect({
      ...live,
      deferReport: (save) => {
        pending.push(save);
      },
    });
    assert.deepEqual(reports(), first);
  }
  assert.equal(pending.length, 2);
  await pending.at(-1)!();
  assert.equal(reports().length, 4);
  const file = reports()
    .filter(({ name }) => name.endsWith('.json'))
    .at(-1)!;
  const last = JSON.parse(readFileSync(join(folder, file.name), 'utf8'));
  assert.deepEqual(last.deliveries.map((item: { delivery: string }) => item.delivery).sort(), [
    'TOY.1',
    'TOY.2',
    'TOY.3',
  ]);
  assert.equal(await run(['observe', ...args], host), 0);
  const result = JSON.parse(world.lines.at(-1)!);
  assert.equal(reports().length, 6);
  const fresh = JSON.parse(readFileSync(result.reportJson, 'utf8'));
  assert.ok(last.figures);
  assert.deepEqual(last.figures, fresh.figures);
});
