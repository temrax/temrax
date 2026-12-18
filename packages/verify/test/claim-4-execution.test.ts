// Claim 4. The full command discovers the tests independently of the graph.
// Only "pair total" can detect the one-byte change in price.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { selectImpact } from '../src/index.ts';
import { toyAffected, toyGraph } from './support/impact.ts';
import { toyContract } from './support/world.ts';

const tests = ['pair.test.mjs', 'price.test.mjs', 'unrelated.test.mjs'];
const graph = toyGraph({
  tests,
  configuration: [],
  modules: [
    { path: 'pair.mjs', imports: ['price.mjs'], open: false },
    { path: 'pair.test.mjs', imports: ['pair.mjs'], open: false },
    { path: 'price.mjs', imports: [], open: false },
    { path: 'price.test.mjs', imports: ['price.mjs'], open: false },
    { path: 'unrelated.test.mjs', imports: [], open: false },
  ],
});

function select(changed: string, unknown: string[] = []) {
  return selectImpact({
    changed: [changed],
    treePaths: [...graph.modules.map((module) => module.path), 'catalog.txt'],
    affected: toyAffected(unknown, [{ group: 'toy-unit', members: tests }]),
    graphs: [{ outcome: 'found', graph, origin: 'produced' }],
    contract: toyContract({ risks: [] }),
    whole: [],
    runners: new Map([['toy-unit', 'toy-runner']]),
  });
}

function run(cwd: string, files: readonly string[]) {
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-isolation=none', '--test-reporter=tap', ...files],
    { cwd, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot }, timeout: 10_000 },
  );
  if (result.error) throw result.error;
  assert.equal(result.signal, null, result.stderr);
  const outcomes = [...result.stdout.matchAll(/^(not ok|ok) \d+ - (.+)$/gm)];
  return {
    exit: result.status,
    passed: outcomes
      .filter((row) => row[1] === 'ok')
      .map((row) => row[2])
      .sort(),
    failed: outcomes
      .filter((row) => row[1] === 'not ok')
      .map((row) => row[2])
      .sort(),
  };
}

test('claim 4: full discovery and the mapped selection expose the same indirect failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-impact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, source: string) => writeFileSync(join(root, name), source);
  const prelude = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
  write('price.mjs', 'export const price = 3;');
  write('pair.mjs', "import { price } from './price.mjs'; export const total = 2 * price;");
  write(
    'pair.test.mjs',
    prelude +
      "import { total } from './pair.mjs'; test('pair total', () => assert.equal(total, 4));",
  );
  write(
    'price.test.mjs',
    prelude +
      "import { price } from './price.mjs'; test('positive price', () => assert.ok(price > 0));",
  );
  write('unrelated.test.mjs', prelude + "test('stock', () => assert.equal(6 - 1, 5));");

  assert.deepEqual(run(root, []), {
    exit: 1,
    passed: ['positive price', 'stock'],
    failed: ['pair total'],
  });
  const selected = select('price.mjs');
  assert.equal(selected.outcome, 'selected');
  assert.equal(selected.selection, 'complete');
  assert.deepEqual(selected.groups, [
    { group: 'toy-unit', members: ['pair.test.mjs', 'price.test.mjs'] },
  ]);
  const members = selected.groups[0]!.members;
  assert.deepEqual(run(root, members), {
    exit: 1,
    passed: ['positive price'],
    failed: ['pair total'],
  });

  write('price.mjs', 'export const price = 2;');
  assert.deepEqual(run(root, members), {
    exit: 0,
    passed: ['pair total', 'positive price'],
    failed: [],
  });
});

test('claim 4: an unmapped catalog change keeps the complete project', () => {
  assert.deepEqual(select('catalog.txt', ['catalog.txt']), {
    outcome: 'selected',
    selection: 'unknown',
    reason: 'unmapped',
    unknown: ['catalog.txt'],
    groups: [
      { group: 'toy-unit', members: ['pair.test.mjs', 'price.test.mjs', 'unrelated.test.mjs'] },
    ],
    narrowed: [],
    whole: ['toy-unit'],
  });
});
