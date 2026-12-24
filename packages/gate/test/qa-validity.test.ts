import assert from 'node:assert/strict';
import { chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { directImports, resolveDirectImports } from '@temrax/core/project-files';
import { resolveConfig } from '@temrax/core/config';
import { qaBaseMoved, qaResults } from '../src/index.ts';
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

test('unresolved local imports, alternative loaders, and non-line Python imports never keep a stale plan', async (t) => {
  interface Row {
    readonly label: string;
    readonly scope: readonly string[];
    readonly file: string;
    readonly content: string;
    readonly extraFiles: Readonly<Record<string, string>>;
    readonly staleChange: Readonly<Record<string, string>>;
    readonly validTwin: Readonly<Record<string, string>>;
  }
  const rows: readonly Row[] = [
    {
      label: 'Python service layout (backend/app/cart.py -> from app.price)',
      scope: ['backend/'],
      file: 'backend/app/cart.py',
      content: 'from app.price import p\nvalue = p\n',
      extraFiles: { 'backend/app/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'backend/app/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python monorepo layout (packages/shop/src/shop/cart.py -> from shop.price)',
      scope: ['packages/shop/'],
      file: 'packages/shop/src/shop/cart.py',
      content: 'from shop.price import p\nvalue = p\n',
      extraFiles: {
        'packages/shop/src/shop/price.py': 'p = 1\n',
        'docs/note.md': 'old\n',
      },
      staleChange: { 'packages/shop/src/shop/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'TS type import resolving to .d.ts',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import type { P } from './types';\nexport const a: P = 1;\n",
      extraFiles: { 'src/types.d.ts': 'export type P = number;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/types.d.ts': 'export type P = string;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'TS .jsx specifier targeting .tsx',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import { C } from './Cart.jsx';\nexport const a = C;\n",
      extraFiles: { 'src/Cart.tsx': 'export const C = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/Cart.tsx': 'export const C = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'TS .js specifier targeting .jsx',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import { C } from './Cart.js';\nexport const a = C;\n",
      extraFiles: { 'src/Cart.jsx': 'export const C = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/Cart.jsx': 'export const C = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'JS createRequire loader',
      scope: ['src/'],
      file: 'src/a.mjs',
      content:
        "import { createRequire } from 'node:module';\nconst req = createRequire(__filename);\nexport const p = req('./price.cjs');\n",
      extraFiles: { 'src/price.cjs': 'module.exports = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.cjs': 'module.exports = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'TS import.meta.glob loader',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "export const rules = import.meta.glob('./rules/*.ts');\n",
      extraFiles: { 'src/rules/x.ts': 'export const x = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/rules/x.ts': 'export const x = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Unresolved relative Vue SFC import',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import Cart from './Cart';\nexport const a = Cart;\n",
      extraFiles: { 'src/Cart.vue': '<template/>\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/Cart.vue': '<template><div/></template>\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Relative folder with package.json main redirect',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import p from './pkg';\nexport const a = p;\n",
      extraFiles: {
        'src/pkg/package.json': JSON.stringify({ main: './lib.js' }),
        'src/pkg/index.ts': 'export default 0;\n',
        'src/pkg/lib.js': 'module.exports = 1;\n',
        'docs/note.md': 'old\n',
      },
      staleChange: { 'src/pkg/lib.js': 'module.exports = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Unresolved platform suffix (.native.ts)',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import p from './price';\nexport const a = p;\n",
      extraFiles: { 'src/price.native.ts': 'export default 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.native.ts': 'export default 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Unresolved query suffix (?raw)',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "import icon from './x.svg?raw';\nexport const a = icon;\n",
      extraFiles: { 'src/x.svg': '<svg/>\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/x.svg': '<svg id="2"/>\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'JS require.context loader',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "export const ctx = require.context('./rules', false, /\\.ts$/);\n",
      extraFiles: { 'src/rules/x.ts': 'export const x = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/rules/x.ts': 'export const x = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'JS require.resolve loader',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "export const path = require.resolve('./price.cjs');\n",
      extraFiles: { 'src/price.cjs': 'module.exports = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.cjs': 'module.exports = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'JS new URL(..., import.meta.url)',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "export const url = new URL('./worker.ts', import.meta.url);\n",
      extraFiles: { 'src/worker.ts': 'export const w = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/worker.ts': 'export const w = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Vitest vi.mock loader',
      scope: ['src/'],
      file: 'src/a.ts',
      content: "vi.mock('../src/price.ts');\nexport const a = 1;\n",
      extraFiles: { 'src/price.ts': 'export const p = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.ts': 'export const p = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Computed import(name) after // inside string literal on the same line',
      scope: ['src/'],
      file: 'src/a.ts',
      content:
        "const u = 'https://example.invalid'; export const load = (name: string) => import(name);\n",
      extraFiles: { 'src/price.ts': 'export const p = 1;\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.ts': 'export const p = 2;\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python inline conditional import',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'if X: from shop.price import p\nvalue = 1\n',
      extraFiles: { 'src/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python import targeting Cython .pyx module',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'from . import price\nvalue = 1\n',
      extraFiles: { 'src/price.pyx': 'cdef int p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.pyx': 'cdef int p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python relative import whose target is absent from the tree',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'from . import generated_price\nvalue = 1\n',
      extraFiles: { 'src/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python from importlib import import_module',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'from importlib import import_module\nmod = import_module("price")\n',
      extraFiles: { 'src/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python runpy.run_path loader',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'import runpy\nrunpy.run_path("price.py")\n',
      extraFiles: { 'src/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
    {
      label: 'Python pytest.importorskip loader',
      scope: ['src/'],
      file: 'src/a.py',
      content: 'import pytest\npytest.importorskip("price")\n',
      extraFiles: { 'src/price.py': 'p = 1\n', 'docs/note.md': 'old\n' },
      staleChange: { 'src/price.py': 'p = 2\n' },
      validTwin: { 'docs/note.md': 'new\n' },
    },
  ];

  for (const row of rows) {
    const rowOptions = {
      version: 8,
      extra: { qa: { required: [{ role: 'qa', paths: [...row.scope] }] } },
    } as const;
    const rowConfig = configOf(rowOptions);
    const repo = gateRepository(t, {
      config: rowOptions,
      baseFiles: { [row.file]: row.content, ...row.extraFiles },
      delivery: {
        [row.file]: row.content + (row.file.endsWith('.py') ? '\n# edit\n' : '\n// edit\n'),
      },
    });
    const plan = original(repo.base);
    const order = plan.record.binding.request;
    for (const [kind, upstream, expected] of [
      ['stale', row.staleChange, 'stale'],
      ['valid twin', row.validTwin, 'effective'],
    ] as const) {
      const base = repo.commitOn(repo.base, upstream);
      const head = repo.mergeOf(base, repo.head);
      const [entry] = await qaResults(repo.git, { base, head }, rowConfig, order, [plan]);
      assert.equal(entry?.validity.status, expected, `${row.label} (${kind})`);
    }
  }

  // Valid twin for Python foreign package: a package name absent from the repository tree stays complete.
  const foreignPy = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'import json\nfrom pathlib import Path\nvalue = 1\n',
      'src/u.py': 'u = 1\n',
    },
    delivery: { 'src/a.py': 'import json\nfrom pathlib import Path\nvalue = 2\n' },
  });
  const foreignPlan = original(foreignPy.base);
  const foreignBase = foreignPy.commitOn(foreignPy.base, { 'src/u.py': 'u = 2\n' });
  const foreignHead = foreignPy.mergeOf(foreignBase, foreignPy.head);
  const [foreignEntry] = await qaResults(
    foreignPy.git,
    { base: foreignBase, head: foreignHead },
    config,
    foreignPlan.record.binding.request,
    [foreignPlan],
  );
  assert.equal(foreignEntry?.validity.status, 'effective', 'Python foreign packages stay complete');

  // Valid twin for string containing // with a static relative import (no dynamic import behind it).
  const urlTwin = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': "const u = 'https://example.invalid';\nimport './d.ts';\nexport const a = 1;\n",
      'src/d.ts': 'export const d = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    delivery: {
      'src/a.ts': "const u = 'https://example.invalid';\nimport './d.ts';\nexport const a = 2;\n",
    },
  });
  const urlPlan = original(urlTwin.base);
  const urlBase = urlTwin.commitOn(urlTwin.base, { 'src/u.ts': 'export const u = 2;\n' });
  const urlHead = urlTwin.mergeOf(urlBase, urlTwin.head);
  const [urlEntry] = await qaResults(
    urlTwin.git,
    { base: urlBase, head: urlHead },
    config,
    urlPlan.record.binding.request,
    [urlPlan],
  );
  assert.equal(
    urlEntry?.validity.status,
    'effective',
    'String // without dynamic import stays complete',
  );
});

test('qaBaseMoved refuses an empty draft when main moved a file in the QA scope', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n', 'docs/note.md': 'old\n' },
    delivery: {},
  });
  const inScope = repo.commitOn(repo.base, { 'src/a.ts': 'export const a = 2;\n' });
  const outScope = repo.commitOn(repo.base, { 'docs/note.md': 'new\n' });
  assert.equal(
    await qaBaseMoved(repo.git, { base: inScope, head: repo.head }, repo.base, config),
    true,
  );
  assert.equal(
    await qaBaseMoved(repo.git, { base: outScope, head: repo.head }, repo.base, config),
    false,
  );
});

test('protective QA validity branches each reject their fault and pass their valid twin', async (t) => {
  // 1. Unreadable judged file (tracked symlink mode 120000) falls back to base-path rule.
  const linkRepo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/u.ts': 'export const u = 1;\n', 'docs/note.md': 'old\n' },
    delivery: {},
  });
  linkRepo.run('checkout', '--quiet', '--detach', linkRepo.base);
  const targetBlob1 = linkRepo.run('hash-object', '-w', 'docs/note.md');
  const targetBlob2 = linkRepo.run('hash-object', '-w', 'src/u.ts');
  linkRepo.run('update-index', '--add', '--cacheinfo', `120000,${targetBlob1},src/link.ts`);
  linkRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add judged symlink');
  const linkBase = linkRepo.run('rev-parse', 'HEAD');
  linkRepo.run('update-index', '--add', '--cacheinfo', `120000,${targetBlob2},src/link.ts`);
  linkRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Retarget judged symlink');
  const linkHead = linkRepo.run('rev-parse', 'HEAD');
  const linkPlan = original(linkBase);
  for (const [label, upstream, expected] of [
    ['unreadable symlink with in-scope move', { 'src/u.ts': 'export const u = 2;\n' }, 'stale'],
    ['unreadable symlink with out-of-scope move', { 'docs/note.md': 'new\n' }, 'effective'],
  ] as const) {
    const base = linkRepo.commitOn(linkBase, upstream);
    const [entry] = await qaResults(
      linkRepo.git,
      { base, head: linkHead },
      config,
      linkPlan.record.binding.request,
      [linkPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // 2. No common ancestor yields unknown even when base also moved .temrax/test-concept.md.
  const orphanRepo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/a.ts': 'export const a = 1;\n', '.temrax/test-concept.md': 'v1\n' },
    delivery: { 'src/a.ts': 'export const a = 2;\n' },
  });
  const orphanPlan = original(orphanRepo.base);
  const movedConceptBase = orphanRepo.commitOn(orphanRepo.base, {
    '.temrax/test-concept.md': 'v2\n',
  });
  const orphanTree = orphanRepo.run('rev-parse', `${orphanRepo.head}^{tree}`);
  const orphanHead = orphanRepo.run('commit-tree', orphanTree, '-m', 'Orphan history');
  for (const [label, base] of [
    ['orphan head on unchanged base', orphanRepo.base],
    ['orphan head on base with moved concept', movedConceptBase],
  ] as const) {
    const [entry] = await qaResults(
      orphanRepo.git,
      { base, head: orphanHead },
      config,
      orphanPlan.record.binding.request,
      [orphanPlan],
    );
    assert.equal(entry?.validity.status, 'unknown', label);
  }
  const [connected] = await qaResults(
    orphanRepo.git,
    { base: orphanRepo.base, head: orphanRepo.head },
    config,
    orphanPlan.record.binding.request,
    [orphanPlan],
  );
  assert.equal(connected?.validity.status, 'effective', 'connected head twin');

  // 3. A stored QA record whose binding.head !== binding.base is never effective.
  const notBasePlan = received(roleResult({ base: orphanRepo.base, head: orphanRepo.head }));
  const [notBaseEntry] = await qaResults(
    orphanRepo.git,
    { base: orphanRepo.base, head: orphanRepo.head },
    config,
    notBasePlan.record.binding.request,
    [notBasePlan],
  );
  assert.equal(notBaseEntry?.validity.status, 'stale', 'binding.head !== binding.base');

  // 4. Triple-slash reference falls back to base-path rule; valid twin without it stays effective.
  const refRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': '/// <reference path="./env.d.ts" />\nexport const a = 1;\n',
      'src/env.d.ts': 'declare const ENV: string;\n',
      'docs/note.md': 'old\n',
    },
    delivery: { 'src/a.ts': '/// <reference path="./env.d.ts" />\nexport const a = 2;\n' },
  });
  const refPlan = original(refRepo.base);
  for (const [label, upstream, expected] of [
    [
      'triple-slash reference in-scope move',
      { 'src/env.d.ts': 'declare const ENV: number;\n' },
      'stale',
    ],
    ['triple-slash reference out-of-scope move', { 'docs/note.md': 'new\n' }, 'effective'],
  ] as const) {
    const base = refRepo.commitOn(refRepo.base, upstream);
    const head = refRepo.mergeOf(base, refRepo.head);
    const [entry] = await qaResults(
      refRepo.git,
      { base, head },
      config,
      refPlan.record.binding.request,
      [refPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // 5. Template interpolation import(`./${name}.ts`) falls back; static template import(`./d.ts`) stays complete.
  const tmplRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': 'export const load = (name: string) => import(`./${name}.ts`);\n',
      'src/price.ts': 'export const p = 1;\n',
      'docs/note.md': 'old\n',
    },
    delivery: {
      'src/a.ts': 'export const load = (name: string) => import(`./${name}.ts`); // 2\n',
    },
  });
  const tmplPlan = original(tmplRepo.base);
  for (const [label, upstream, expected] of [
    ['template ${...} import in-scope move', { 'src/price.ts': 'export const p = 2;\n' }, 'stale'],
    ['template ${...} import out-of-scope move', { 'docs/note.md': 'new\n' }, 'effective'],
  ] as const) {
    const base = tmplRepo.commitOn(tmplRepo.base, upstream);
    const head = tmplRepo.mergeOf(base, tmplRepo.head);
    const [entry] = await qaResults(
      tmplRepo.git,
      { base, head },
      config,
      tmplPlan.record.binding.request,
      [tmplPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }
  const staticTmplRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': 'export const load = () => import(`./d.ts`);\n',
      'src/d.ts': 'export const d = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    delivery: { 'src/a.ts': 'export const load = () => import(`./d.ts`); // 2\n' },
  });
  const staticTmplPlan = original(staticTmplRepo.base);
  const staticTmplBase = staticTmplRepo.commitOn(staticTmplRepo.base, {
    'src/u.ts': 'export const u = 2;\n',
  });
  const [staticTmplEntry] = await qaResults(
    staticTmplRepo.git,
    { base: staticTmplBase, head: staticTmplRepo.mergeOf(staticTmplBase, staticTmplRepo.head) },
    config,
    staticTmplPlan.record.binding.request,
    [staticTmplPlan],
  );
  assert.equal(staticTmplEntry?.validity.status, 'effective', 'static backtick import twin');

  // 6. Unclosed Python import parenthesis falls back; closed parenthesis stays complete.
  const openPyRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'from . import (d,\n    e\n',
      'src/d.py': 'd = 1\n',
      'src/e.py': 'e = 1\n',
      'docs/note.md': 'old\n',
    },
    delivery: { 'src/a.py': 'from . import (d,\n    e\n# edit\n' },
  });
  const openPyPlan = original(openPyRepo.base);
  for (const [label, upstream, expected] of [
    ['unclosed Python import bracket in-scope move', { 'src/e.py': 'e = 2\n' }, 'stale'],
    ['unclosed Python import bracket out-of-scope move', { 'docs/note.md': 'new\n' }, 'effective'],
  ] as const) {
    const base = openPyRepo.commitOn(openPyRepo.base, upstream);
    const head = openPyRepo.mergeOf(base, openPyRepo.head);
    const [entry] = await qaResults(
      openPyRepo.git,
      { base, head },
      config,
      openPyPlan.record.binding.request,
      [openPyPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }

  // 7. Workspace @temrax/* package without a manifest falls back to base-path rule; with manifest stays complete.
  const noManifestRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': "import '@temrax/lib';\nexport const a = 1;\n",
      'packages/lib/src/api.ts': 'export const api = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
      'docs/note.md': 'old\n',
    },
    delivery: { 'src/a.ts': "import '@temrax/lib';\nexport const a = 2;\n" },
  });
  const noManifestPlan = original(noManifestRepo.base);
  for (const [label, upstream, expected] of [
    [
      'workspace package without manifest in-scope move',
      { 'src/u.ts': 'export const u = 2;\n' },
      'stale',
    ],
    [
      'workspace package without manifest out-of-scope move',
      { 'docs/note.md': 'new\n' },
      'effective',
    ],
  ] as const) {
    const base = noManifestRepo.commitOn(noManifestRepo.base, upstream);
    const head = noManifestRepo.mergeOf(base, noManifestRepo.head);
    const [entry] = await qaResults(
      noManifestRepo.git,
      { base, head },
      config,
      noManifestPlan.record.binding.request,
      [noManifestPlan],
    );
    assert.equal(entry?.validity.status, expected, label);
  }
  const withManifestRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.ts': "import '@temrax/lib';\nexport const a = 1;\n",
      'packages/lib/package.json': JSON.stringify({ exports: './src/api.ts' }),
      'packages/lib/src/api.ts': 'export const api = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    delivery: { 'src/a.ts': "import '@temrax/lib';\nexport const a = 2;\n" },
  });
  const withManifestPlan = original(withManifestRepo.base);
  const withManifestBase = withManifestRepo.commitOn(withManifestRepo.base, {
    'src/u.ts': 'export const u = 2;\n',
  });
  const [withManifestEntry] = await qaResults(
    withManifestRepo.git,
    {
      base: withManifestBase,
      head: withManifestRepo.mergeOf(withManifestBase, withManifestRepo.head),
    },
    config,
    withManifestPlan.record.binding.request,
    [withManifestPlan],
  );
  assert.equal(
    withManifestEntry?.validity.status,
    'effective',
    'workspace package with manifest twin',
  );
});
