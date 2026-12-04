// Claim 8 at the test graph and graph cache boundaries: a graph is read exactly, and a cache entry
// is used only for exactly its key; a stale, foreign or broken graph is never used.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  canonicalJson,
  graphCacheEntryName,
  graphFor,
  maximumGraphLength,
  readTestGraph,
  sha256,
  TestGraphRefusal,
  testGraphText,
  VerifyRefusal,
  type GraphKey,
  type TestGraph,
} from '../src/index.ts';
import { toyDigest, toyGraph, toySource, toyTree } from './support/impact.ts';
import { temporaryFolder } from './support/world.ts';

const valid = testGraphText(toyGraph());

function refusal(text: string): string {
  try {
    readTestGraph(text);
  } catch (error) {
    if (error instanceof TestGraphRefusal) return error.code;
    throw error;
  }
  return 'read';
}
/** The canonical text of the toy graph with `change` applied to a plain copy. */
function changed(change: (graph: Record<string, unknown>) => void): string {
  const graph = JSON.parse(valid) as Record<string, unknown>;
  change(graph);
  return canonicalJson(graph);
}
const modulesOf = (graph: Record<string, unknown>) =>
  graph.modules as { path: string; imports: string[]; open: unknown }[];

test('claim 8: the valid canonical graph reads; its version-2 twin is unsupported', () => {
  assert.deepEqual(readTestGraph(valid), toyGraph());
  assert.equal(refusal(changed((graph) => (graph.schemaVersion = 2))), 'unsupported_version');
  assert.equal(refusal(changed((graph) => (graph.schemaVersion = 7))), 'unsupported_version');
});

test('claim 8: text that is not exactly a canonical graph refuses', () => {
  const cases: [string, string, string][] = [
    ['not JSON', '{"kind":', 'invalid_json'],
    ['a byte-order mark', '\uFEFF' + valid, 'invalid_document'],
    ['white space', JSON.stringify(JSON.parse(valid), null, 1), 'invalid_document'],
    [
      'keys out of order',
      valid.replace('"kind":"test-graph",', '').slice(0, -1) + ',"kind":"test-graph"}',
      'invalid_document',
    ],
    [
      'a repeated key',
      valid.replace('"kind":"test-graph",', '"kind":"test-graph","kind":"test-graph",'),
      'invalid_document',
    ],
    ['an array', '[]', 'invalid_document'],
    ['no version', changed((graph) => delete graph.schemaVersion), 'invalid_document'],
    ['version 0', changed((graph) => (graph.schemaVersion = 0)), 'invalid_document'],
    ['version as text', changed((graph) => (graph.schemaVersion = '1')), 'invalid_document'],
    ['version 1.0', valid.replace('"schemaVersion":1', '"schemaVersion":1.0'), 'invalid_document'],
    ['another kind', changed((graph) => (graph.kind = 'base-plan')), 'invalid_document'],
    ['an extra field', changed((graph) => (graph.note = 'toy')), 'invalid_document'],
    [
      'a prototype key',
      changed((graph) =>
        Object.defineProperty(graph, '__proto__', { value: {}, enumerable: true }),
      ),
      'invalid_document',
    ],
    ['no tree', changed((graph) => delete graph.tree), 'invalid_document'],
    ['a short tree', changed((graph) => (graph.tree = 'a'.repeat(39))), 'invalid_document'],
    ['an upper-case tree', changed((graph) => (graph.tree = 'A'.repeat(40))), 'invalid_document'],
    ['a runner name out of form', changed((graph) => (graph.runner = 'Toy')), 'invalid_document'],
    ['runner version 0', changed((graph) => (graph.runnerVersion = 0)), 'invalid_document'],
    [
      'runner version 1.5',
      valid.replace('"runnerVersion":1', '"runnerVersion":1.5'),
      'invalid_document',
    ],
    [
      'runner version too large',
      changed((graph) => (graph.runnerVersion = 2147483648)),
      'invalid_document',
    ],
    ['tests unsorted', changed((graph) => (graph.tests as string[]).reverse()), 'invalid_document'],
    [
      'a test twice',
      changed((graph) => (graph.tests as string[]).push('toy/test/shared.test.ts')),
      'invalid_document',
    ],
    [
      'a test that is no module',
      changed((graph) => (graph.tests = [...(graph.tests as string[]), 'toy/zz.test.ts'])),
      'invalid_document',
    ],
    [
      'an import that is no module',
      changed((graph) => modulesOf(graph)[0]!.imports.push('toy/zz.ts')),
      'invalid_document',
    ],
    [
      'imports unsorted',
      changed(
        (graph) =>
          (modulesOf(graph).find((m) => m.path === 'toy/src/alpha.ts')!.imports = [
            'toy/src/shared.ts',
            'toy/src/beta.ts',
          ]),
      ),
      'invalid_document',
    ],
    ['modules unsorted', changed((graph) => modulesOf(graph).reverse()), 'invalid_document'],
    [
      'a module twice',
      changed((graph) => modulesOf(graph).splice(1, 0, modulesOf(graph)[0]!)),
      'invalid_document',
    ],
    ['open as text', changed((graph) => (modulesOf(graph)[0]!.open = 'false')), 'invalid_document'],
    [
      'a module field more',
      changed((graph) => Object.assign(modulesOf(graph)[0]!, { kind: 'x' })),
      'invalid_document',
    ],
    [
      'a module field less',
      changed((graph) => delete (modulesOf(graph)[0] as Partial<{ open: unknown }>).open),
      'invalid_document',
    ],
    ['no configuration', changed((graph) => delete graph.configuration), 'invalid_document'],
    [
      'configuration unsorted',
      changed((graph) => (graph.configuration = ['z.json', 'package.json'])),
      'invalid_document',
    ],
    [
      'configuration not a path',
      changed((graph) => (graph.configuration = ['../package.json'])),
      'invalid_document',
    ],
  ];
  for (const [path, label] of [
    ['../toy/x.ts', 'a parent segment'],
    ['/toy/x.ts', 'an absolute path'],
    ['toy\\x.ts', 'a backslash'],
    ['C:/toy/x.ts', 'a drive'],
    ['toy//x.ts', 'an empty segment'],
    ['toy/./x.ts', 'a dot segment'],
    ['toy/x\u0001.ts', 'a control character'],
    ['toy/x\uD800.ts', 'a lone surrogate'],
  ] as const)
    cases.push([
      label,
      changed((graph) => {
        modulesOf(graph).unshift({ path, imports: [], open: false });
        modulesOf(graph).sort((one, other) => (one.path < other.path ? -1 : 1));
      }),
      'invalid_document',
    ]);
  for (const [label, text, code] of cases) assert.equal(refusal(text), code, label);
  assert.equal(refusal(' '.repeat(maximumGraphLength + 1)), 'invalid_document');
});

const key: GraphKey = {
  tree: toyTree,
  runner: { runner: 'toy-runner', runnerVersion: 1 },
  adapter: { name: 'toy', version: 1 },
  configuration: toyDigest,
  profile: 'e'.repeat(64),
};
function cacheFolders(context: TestContext) {
  const root = temporaryFolder(context, 'graph-cache');
  const folder = join(root, 'cache');
  const candidate = join(root, 'candidate');
  mkdirSync(folder);
  mkdirSync(candidate);
  return { folder, candidate };
}

test('graph cache: a produced graph is written and found again only for exactly its key', async (context) => {
  const cache = cacheFolders(context);
  const source = toySource();
  const first = await graphFor({ key, source, cache });
  assert.deepEqual(first, { outcome: 'found', graph: toyGraph(), origin: 'produced' });
  assert.deepEqual(readdirSync(cache.folder), [graphCacheEntryName(key)]);
  assert.deepEqual(await graphFor({ key, source, cache }), {
    outcome: 'found',
    graph: toyGraph(),
    origin: 'cache',
  });
  assert.equal(source.produced.length, 1);
  // Each field of the key names another entry: the source is asked again.
  const others: GraphKey[] = [
    { ...key, tree: 'd'.repeat(40) },
    { ...key, runner: { runner: 'toy-runner', runnerVersion: 2 } },
    { ...key, runner: { runner: 'toy-other', runnerVersion: 1 } },
    { ...key, adapter: { name: 'toy', version: 2 } },
    { ...key, adapter: { name: 'toy-other', version: 1 } },
    { ...key, configuration: 'f'.repeat(64) },
    { ...key, profile: 'f'.repeat(64) },
  ];
  for (const other of others) {
    const asked: number = source.produced.length;
    const lookup = await graphFor({ key: other, source, cache });
    assert.equal(source.produced.length, asked + 1);
    // The toy source answers the toy tree and runner: for another one it is foreign.
    const bound =
      other.tree === key.tree &&
      other.runner.runner === 'toy-runner' &&
      other.runner.runnerVersion === 1;
    assert.equal(lookup.outcome, bound ? 'found' : 'failed');
    if (!bound) assert.deepEqual(lookup, { outcome: 'failed', reason: 'foreign_graph' });
  }
});

test('graph cache: a broken, foreign or altered entry is never used; the graph is produced again', async (context) => {
  const cache = cacheFolders(context);
  const source = toySource();
  await graphFor({ key, source, cache });
  const entry = join(cache.folder, graphCacheEntryName(key));
  const stored = readFileSync(entry, 'utf8');
  const record = JSON.parse(stored) as { key: GraphKey; graph: TestGraph };
  const emptied = toyGraph({
    modules: toyGraph().modules.map((module) => ({ ...module, imports: [] })),
  });
  const broken: [string, string][] = [
    ['not JSON', '{'],
    ['not canonical', JSON.stringify(record, null, 1)],
    ['another key', canonicalJson({ ...record, key: { ...key, profile: 'f'.repeat(64) } })],
    [
      'a graph of another tree',
      canonicalJson({ ...record, graph: { ...record.graph, tree: 'd'.repeat(40) } }),
    ],
    [
      'a graph of another runner',
      canonicalJson({ ...record, graph: { ...record.graph, runner: 'toy-other' } }),
    ],
    [
      'a refused graph',
      canonicalJson({ ...record, graph: { ...record.graph, tests: ['toy/zz.test.ts'] } }),
    ],
    ['another kind', canonicalJson({ ...record, kind: 'test-graph' })],
    ['version 2', canonicalJson({ ...record, schemaVersion: 2 })],
    ['an extra field', canonicalJson({ ...record, note: 'toy' })],
    ['a byte-order mark', '\uFEFF' + stored],
    [
      'no digest',
      canonicalJson(
        Object.fromEntries(Object.entries(record).filter(([name]) => name !== 'digest')),
      ),
    ],
    ['another digest', canonicalJson({ ...record, digest: 'f'.repeat(64) })],
  ];
  for (const [label, text] of broken) {
    writeFileSync(entry, text);
    const asked: number = source.produced.length;
    assert.deepEqual(
      await graphFor({ key, source, cache }),
      { outcome: 'found', graph: toyGraph(), origin: 'produced' },
      label,
    );
    assert.equal(source.produced.length, asked + 1, label);
    assert.equal(readFileSync(entry, 'utf8'), stored, label);
  }
  // A graph altered under the right key without its digest is no entry either.
  writeFileSync(entry, canonicalJson({ ...record, graph: emptied }));
  const altered = await graphFor({ key, source, cache });
  assert.equal(altered.outcome === 'found' && altered.origin, 'produced');
  assert.equal(readFileSync(entry, 'utf8'), stored);
  // The limit, as the README states it: the folder is verifier state; a writer with the user's
  // rights who also writes the digest forges an entry the cache cannot tell from its own.
  writeFileSync(
    entry,
    canonicalJson({ ...record, graph: emptied, digest: sha256(testGraphText(emptied)) }),
  );
  assert.deepEqual(await graphFor({ key, source, cache }), {
    outcome: 'found',
    graph: emptied,
    origin: 'cache',
  });
});

test('graph cache: an entry reached through a link is no entry', async (context) => {
  const cache = cacheFolders(context);
  const source = toySource();
  const elsewhere = join(cache.candidate, 'planted.json');
  writeFileSync(
    elsewhere,
    canonicalJson({ schemaVersion: 1, kind: 'test-graph-cache', key, graph: toyGraph() }),
  );
  try {
    symlinkSync(elsewhere, join(cache.folder, graphCacheEntryName(key)), 'file');
  } catch {
    context.skip('this host cannot create a file link');
    return;
  }
  const lookup = await graphFor({ key, source, cache });
  assert.equal(lookup.outcome === 'found' && lookup.origin, 'produced');
});

test('graph cache: a folder inside, at or above the candidate refuses; a missing one too', async (context) => {
  const cache = cacheFolders(context);
  const source = toySource();
  const inside = join(cache.candidate, '.temrax', 'graphs');
  mkdirSync(inside, { recursive: true });
  for (const folder of [inside, cache.candidate, join(cache.candidate, '..')])
    await assert.rejects(
      graphFor({ key, source, cache: { folder, candidate: cache.candidate } }),
      (error: unknown) => error instanceof VerifyRefusal && error.code === 'candidate_source',
    );
  await assert.rejects(
    graphFor({
      key,
      source,
      cache: { folder: join(cache.folder, 'missing'), candidate: cache.candidate },
    }),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'unresolvable_source',
  );
  assert.deepEqual(source.produced, []);
});

test('graph source: a failing, refused or foreign answer is a failed lookup, never a graph', async () => {
  const cases: [string, () => string, string][] = [
    [
      'throws',
      () => {
        throw new Error('toy');
      },
      'producer_failed',
    ],
    ['not JSON', () => 'toy', 'invalid_json'],
    ['version 2', () => changed((graph) => (graph.schemaVersion = 2)), 'unsupported_version'],
    ['not canonical', () => JSON.stringify(toyGraph(), null, 1), 'invalid_document'],
    ['another tree', () => testGraphText(toyGraph({ tree: 'd'.repeat(40) })), 'foreign_graph'],
    ['another runner', () => testGraphText(toyGraph({ runner: 'toy-other' })), 'foreign_graph'],
    [
      'another runner version',
      () => testGraphText(toyGraph({ runnerVersion: 2 })),
      'foreign_graph',
    ],
  ];
  for (const [label, text, reason] of cases)
    assert.deepEqual(
      await graphFor({ key, source: toySource(text), cache: null }),
      { outcome: 'failed', reason },
      label,
    );
});
