// The file shown at startup and the completed refresh are two whole observations.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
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
    const page = dataOf(html());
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
