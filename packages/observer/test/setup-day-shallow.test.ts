import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { readSetupDay, readMainLine } from '../src/index.ts';
import { git, MAIN, toy } from './support/deliveries.ts';

test('one visible commit before setup is insufficient when the earlier history is shallow', async (t) => {
  const { folder, repository, write } = toy(t);
  write('2026-02-01T12:00:00Z', 'old.txt', 'work', 'Before setup');
  write('2026-03-01T12:00:00Z', 'temrax.config.json', '{}', 'Setup');
  write('2026-03-02T12:00:00Z', 'new.txt', 'more', 'After setup');
  const shallow = folder + '/short';
  git(
    folder,
    null,
    'clone',
    '--quiet',
    '--depth=3',
    '--branch=main',
    pathToFileURL(repository).href,
    shallow,
  );
  async function day(from: string) {
    const { line } = await readMainLine(from, { main: MAIN, idPattern: null });
    return readSetupDay(from, {
      line,
      marks: [],
      heads: [],
      now: Date.parse('2026-04-01T12:00:00Z'),
    });
  }
  assert.equal((await day(repository))?.setUpAt, '2026-03-01T12:00:00.000Z');
  assert.equal(await day(shallow), null);
});
