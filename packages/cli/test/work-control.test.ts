import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { makeWorld } from './support/world.ts';

test('route status reports only progress and never follows a caller-supplied path', async (t) => {
  const { lines, host } = makeWorld(t);
  const id = randomUUID();
  const folder = join(placesOf(host.home).state, 'work', 'v1', 'jobs', id);
  mkdirSync(join(folder, 'progress'), { recursive: true });
  writeFileSync(join(folder, 'started'), '');
  writeFileSync(join(folder, 'answer'), 'private answer');
  writeFileSync(join(folder, 'progress', 'running-7-unknown-item.completed'), '');
  const status = (job: string) => run(['route', 'status', '--job', job], host);
  assert.equal(await status(id), EXIT.passed);
  const { elapsedMs, ...fields } = JSON.parse(lines.pop()!);
  assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0);
  assert.deepEqual(fields, {
    state: 'running',
    steps: 7,
    tokens: null,
    lastEvent: 'item.completed',
  });
  assert.equal(await status('../' + id), EXIT.refused);
  assert.equal(await status(folder), EXIT.refused);
  assert.equal(
    await run(['route', 'reap', '--job', id, '--worktree', folder], host),
    EXIT.jobBlocked,
  );
  assert.deepEqual(JSON.parse(lines.pop()!), { released: false });
});
