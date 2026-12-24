import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { directImports, resolveDirectImports } from '@temrax/core/project-files';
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
  const unrelatedRoleAndProfile = text
    .replace('"xhigh"', '"high"')
    .replace('"sol",\n          "fable"', '"fable",\n          "sol"');
  const cases = [
    ['unrelated profile and role', unrelatedRoleAndProfile, 'effective'],
    ['same name, new effort', text.replace(/("id": "opus"[^}]+)"high"/u, '$1"low"'), 'stale'],
    ['same name, new model', text.replace('claude-opus-5-5', 'claude-opus-5-6'), 'stale'],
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

test('a plan written on an empty draft follows the later candidate diff (R7 and R8)', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/judged.ts': 'export const j = 1;\n',
      'src/neighbour.ts': 'export const n = 1;\n',
    },
    delivery: {},
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const movedMain = repo.commitOn(repo.base, { 'src/neighbour.ts': 'export const n = 2;\n' });

  // R7: candidate edits src/judged.ts after main edited src/neighbour.ts -> effective.
  const r7Head = repo.mergeOf(
    movedMain,
    repo.commitOn(repo.base, { 'src/judged.ts': 'export const j = 2;\n' }),
  );
  const [r7] = await qaResults(repo.git, { base: movedMain, head: r7Head }, config, order, [plan]);
  assert.equal(r7?.validity.status, 'effective');

  // R8: candidate edits src/neighbour.ts after main edited src/neighbour.ts -> stale.
  const r8Head = repo.commitOn(movedMain, { 'src/neighbour.ts': 'export const n = 3;\n' });
  const [r8] = await qaResults(repo.git, { base: movedMain, head: r8Head }, config, order, [plan]);
  assert.equal(r8?.validity.status, 'stale');
});

test('unreadable stored versions of a judged file yield unknown instead of effective (R10)', async (t) => {
  const a = "import './d.ts';\nexport const value = 1;\n";
  const repo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': a, 'src/d.ts': 'export const d = 1;\n' },
    delivery: { 'src/a.ts': a.replace('1', '2') },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  const base = repo.commitOn(repo.base, { 'src/d.ts': 'export const d = 2;\n' });
  const head = repo.mergeOf(base, repo.head);

  // Twin R3: intact blobs detect the direct import change as stale.
  const [twin] = await qaResults(repo.git, { base, head }, config, order, [plan]);
  assert.equal(twin?.validity.status, 'stale');

  // Remove every loose blob object of src/a.ts so every stored version is unreadable.
  for (const rev of [base, head]) {
    const blob = repo.run('rev-parse', `${rev}:src/a.ts`);
    const file = join(repo.git.repository, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    chmodSync(file, 0o666);
    rmSync(file, { force: true });
  }
  const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
  assert.equal(entry?.validity.status, 'unknown');
});

test('QA always compares .temrax/test-concept.md regardless of qa.required paths', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': 'export const a = 1;\n',
      'docs/other.md': 'old\n',
      '.temrax/test-concept.md': 'v1\n',
    },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const plan = original(repo.base);
  const order = plan.record.binding.request;
  for (const [label, upstream, expected] of [
    ['unrelated docs change', { 'docs/other.md': 'new\n' }, 'effective'],
    ['concept edited', { '.temrax/test-concept.md': 'v2\n' }, 'stale'],
    ['concept deleted', { '.temrax/test-concept.md': null }, 'stale'],
    ['concept case variant', { '.TEMRAX/Test-Concept.md': 'v3\n' }, 'stale'],
  ] as const) {
    const base = repo.commitOn(repo.base, upstream);
    const head = repo.mergeOf(base, repo.head);
    const [entry] = await qaResults(repo.git, { base, head }, config, order, [plan]);
    assert.equal(entry?.validity.status, expected, label);
  }
  // Adding a concept file when none existed at the plan base also invalidates the plan.
  const withoutConcept = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n' },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const addedPlan = original(withoutConcept.base);
  const addedBase = withoutConcept.commitOn(withoutConcept.base, {
    '.temrax/test-concept.md': 'new concept\n',
  });
  const addedHead = withoutConcept.mergeOf(addedBase, withoutConcept.head);
  const [addedEntry] = await qaResults(
    withoutConcept.git,
    { base: addedBase, head: addedHead },
    config,
    addedPlan.record.binding.request,
    [addedPlan],
  );
  assert.equal(addedEntry?.validity.status, 'stale', 'concept added');
});

test('QA falls back to the base-path rule when judged imports cannot all be read, and folds import case', async (t) => {
  // Case-folded direct JS/TS import: `import './D.ts'` and `import './E.JS'` still catch `src/d.ts` and `src/e.ts`.
  const foldedRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': "import './D.ts';\nimport './E.JS';\nimport 'node:fs';\nexport const a = 1;\n",
      'src/d.ts': 'export const d = 1;\n',
      'src/e.ts': 'export const e = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    delivery: {
      'src/a.ts': "import './D.ts';\nimport './E.JS';\nimport 'node:fs';\nexport const a = 2;\n",
    },
  });
  const foldedPlan = original(foldedRepo.base);
  for (const [label, upstream, expected] of [
    ['case-folded direct .ts import', { 'src/d.ts': 'export const d = 2;\n' }, 'stale'],
    ['case-folded uppercase .JS -> .ts import', { 'src/e.ts': 'export const e = 2;\n' }, 'stale'],
    [
      'known relative + node builtin with unrelated neighbour',
      { 'src/u.ts': 'export const u = 2;\n' },
      'effective',
    ],
  ] as const) {
    const base = foldedRepo.commitOn(foldedRepo.base, upstream);
    const head = foldedRepo.mergeOf(base, foldedRepo.head);
    const [entry] = await qaResults(
      foldedRepo.git,
      { base, head },
      config,
      foldedPlan.record.binding.request,
      [foldedPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // Python multi-line parenthesized imports still resolve direct imports while unrelated neighbours stay effective.
  const pyMultiRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'from . import (\n    d,\n)\nvalue = 1\n',
      'src/d.py': 'd = 1\n',
      'src/u.py': 'u = 1\n',
    },
    delivery: { 'src/a.py': 'from . import (\n    d,\n)\nvalue = 2\n' },
  });
  const pyMultiPlan = original(pyMultiRepo.base);
  for (const [label, upstream, expected] of [
    ['Python multi-line direct import changed', { 'src/d.py': 'd = 2\n' }, 'stale'],
    ['Python multi-line unrelated neighbour', { 'src/u.py': 'u = 2\n' }, 'effective'],
  ] as const) {
    const base = pyMultiRepo.commitOn(pyMultiRepo.base, upstream);
    const head = pyMultiRepo.mergeOf(base, pyMultiRepo.head);
    const [entry] = await qaResults(
      pyMultiRepo.git,
      { base, head },
      config,
      pyMultiPlan.record.binding.request,
      [pyMultiPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // Review directImports keeps finding literal relative imports in non-JS/TS files (e.g. .vue),
  // while resolveDirectImports marks them incomplete so QA falls back to the base-path rule.
  const vueEntries = new Set(['src/App.vue', 'src/helper.ts']);
  const vueText = "<script setup>\nimport { x } from './helper.ts';\n</script>\n";
  assert.ok(directImports('src/App.vue', vueText, vueEntries, new Map()).has('src/helper.ts'));
  assert.equal(
    resolveDirectImports('src/App.vue', vueText, vueEntries, new Map(), { foldCase: true })
      .complete,
    false,
  );

  // Unsupported languages (Java, Rust) and unreadable TS aliases/workspace packages/dynamic imports
  // fall back to the old rule: any change in qa.required paths (`src/`) invalidates, while docs/ stays valid.
  for (const [label, file, content] of [
    ['Java source', 'src/App.java', 'import demo.Price;\nclass App {}\n'],
    ['Rust crate import', 'src/app.rs', 'use crate::price;\nfn main() {}\n'],
    ['TS path alias', 'src/a.ts', "import { price } from '@/price';\nexport const x = price;\n"],
    [
      'third-party workspace package',
      'src/a.ts',
      "import { lib } from '@acme/lib';\nexport const x = lib;\n",
    ],
    ['dynamic JS import', 'src/a.ts', 'export const load = (name: string) => import(name);\n'],
    [
      'dynamic Python import',
      'src/a.py',
      'import importlib\nmod = importlib.import_module("price")\n',
    ],
  ] as const) {
    const repo = gateRepository(t, {
      config: options,
      baseFiles: {
        [file]: content,
        'src/price.ts': 'export const price = 1;\n',
        'docs/readme.md': 'old\n',
      },
      delivery: { [file]: content + '// edit\n' },
    });
    const plan = original(repo.base);
    for (const [changeLabel, upstream, expected] of [
      ['in QA scope', { 'src/price.ts': 'export const price = 2;\n' }, 'stale'],
      ['outside QA scope', { 'docs/readme.md': 'new\n' }, 'effective'],
    ] as const) {
      const base = repo.commitOn(repo.base, upstream);
      const head = repo.mergeOf(base, repo.head);
      const [entry] = await qaResults(
        repo.git,
        { base, head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.equal(entry?.validity.status, expected, `${label} (${changeLabel})`);
    }
  }
});
