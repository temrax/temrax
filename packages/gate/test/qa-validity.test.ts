import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import { configOf, projectText, received, roleResult } from './support/world.ts';

const options = {
  version: 8,
  extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
} as const;
const config = configOf(options);
const original = (base: string) => received(roleResult({ base, head: base }));

// The arrows in the fixture are A -> D -> T and A -> outside. U has no edges.
// Expected answers are fixed here, independently of path and import resolution.
test('one original QA plan follows the package and one import hop across clean merges', async (t) => {
  const a = "import './d.js';\nimport '../outside.ts';\n\nexport const value = 1;\n";
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': a,
      'src/d.ts': "import './t.ts';",
      'src/t.ts': 'old',
      'outside.ts': 'old',
      'src/u.ts': 'old',
    },
    delivery: { 'src/a.ts': a.replace('1', '2') },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const cases: [string, Record<string, string | null>, string][] = [
    ['neighbours', { 'src/u.ts': 'new', 'src/next.ts': 'new' }, 'effective'],
    ['transitive', { 'src/t.ts': 'new' }, 'effective'],
    ['own file', { 'src/a.ts': '// upstream\n' + a }, 'stale'],
    ['direct', { 'src/d.ts': 'new' }, 'stale'],
    ['direct and unrelated', { 'src/u.ts': 'new', 'src/d.ts': 'new' }, 'stale'],
    ['outside scope', { 'outside.ts': 'new' }, 'stale'],
    ['deleted target', { 'outside.ts': null }, 'stale'],
  ];
  for (const [label, upstream, expected] of cases) {
    const base = repo.commitOn(repo.base, upstream);
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
    assert.equal(entry?.validity.status, expected, label);
    assert.equal(entry?.digest, plan.digest);
  }
});

test('QA checks both sides of a changed import and ignores unjudged sources', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'from . import old',
      'src/old.py': 'old',
      'src/new.py': 'old',
      'src/other.py': 'old',
    },
    delivery: { 'src/a.py': 'from . import new', 'helper.py': 'import other' },
  });
  const plan = original(repo.base);
  for (const [path, expected] of [
    ['src/old.py', 'stale'],
    ['src/new.py', 'stale'],
    ['src/other.py', 'effective'],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: 'new' });
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, config, plan.record.binding.request, [
      plan,
    ]);
    assert.equal(entry?.validity.status, expected, path);
  }
});

test('QA checks the workspace export even before the feature incorporates main', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'packages/lib/package.json': JSON.stringify({ exports: { './api': './src/api.ts' } }),
      'packages/lib/src/api.ts': 'old',
    },
    delivery: { 'src/a.ts': "import '@temrax/lib/api';" },
  });
  const plan = original(repo.base);
  for (const [path, expected] of [
    ['packages/lib/src/other.ts', 'effective'],
    ['packages/lib/src/api.ts', 'stale'],
    ['packages/lib/package.json', 'stale'],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: 'new' });
    const [entry] = await qaResults(
      repo.git,
      { base, head: repo.head },
      config,
      plan.record.binding.request,
      [plan],
    );
    assert.equal(entry?.validity.status, expected, path);
  }
});

test('QA follows the order, role paths and selected profile, independent of other settings', async (t) => {
  const repo = gateRepository(t, { config: options });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const text = projectText(options);
  const cases = [
    ['unrelated profile', text.replace('"xhigh"', '"high"'), 'effective'],
    ['same name, new effort', text.replace(/("id": "opus"[^}]+)"high"/u, '$1"low"'), 'stale'],
    ['new assignment', text.replace('"opus"', '"fable"'), 'stale'],
    ['new paths', text.replace('"src/"', '"more/", "src/"'), 'stale'],
  ] as const;
  for (const [label, project, expected] of cases) {
    assert.notEqual(project, text, label);
    const base = repo.commitOn(repo.base, { 'temrax.config.json': project });
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, resolveConfig({ project }), order, [
      plan,
    ]);
    assert.equal(entry?.validity.status, expected, label);
  }
  const missing = original('f'.repeat(40));
  for (const [request, record, expected] of [
    [order, missing, 'unknown'],
    [order, plan, 'effective'],
    ['0'.repeat(64), plan, 'stale'],
  ] as const) {
    const [entry] = await qaResults(repo.git, repo, config, request, [record]);
    assert.equal(entry?.validity.status, expected);
  }
});
