import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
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
// Expected answers are fixed here, independently of path and reference matching.
test('one original QA plan follows the package and one reference hop across clean merges', async (t) => {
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

interface AcceptanceRow {
  readonly id: string;
  readonly rolePaths: readonly string[];
  readonly judged: string;
  readonly withRef: string;
  readonly withoutRef: string;
  readonly baseFiles: Record<string, string>;
  readonly symlink?: { readonly path: string; readonly targetPath: string };
  readonly checks: readonly {
    readonly label: string;
    readonly moved: Record<string, string>;
    readonly expected: 'stale' | 'effective';
  }[];
}

// Acceptance table for the 6-point reference rule (Row 25 runs every row with the reference
// on base-only as well as candidate-only).
const acceptanceRows: readonly AcceptanceRow[] = [
  {
    id: '1: JS relative ./types -> .d.ts',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import type { T } from './types';\nexport const a = 1;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/types.d.ts': 'export type T = string;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'types.d.ts counts',
        moved: { 'src/types.d.ts': 'export type T = number;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '2: JS relative ./Cart.jsx -> Cart.tsx',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import { Cart } from './Cart.jsx';\nexport const a = Cart;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/Cart.tsx': 'export const Cart = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'Cart.tsx counts',
        moved: { 'src/Cart.tsx': 'export const Cart = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '3: JS relative ./price.js -> price.d.ts beside price.js',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import { p } from './price.js';\nexport const a = p;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/price.js': 'export const p = 1;\n',
      'src/price.d.ts': 'export declare const p: number;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'price.d.ts counts',
        moved: { 'src/price.d.ts': 'export declare const p: string;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '4: JS relative ./lib -> src/lib/core.ts',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import { c } from './lib';\nexport const a = c;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/lib/core.ts': 'export const c = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'src/lib/core.ts counts',
        moved: { 'src/lib/core.ts': 'export const c = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '5: JS relative ./d.ts keeps unrelated src/u.ts and test/u.test.ts',
    rolePaths: ['src/', 'test/'],
    judged: 'src/a.ts',
    withRef: "import './d.ts';\nexport const a = 1;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/d.ts': 'export const d = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
      'test/u.test.ts': 'export const t = 1;\n',
    },
    checks: [
      {
        label: 'unrelated src/u.ts and test/u.test.ts keep',
        moved: { 'src/u.ts': 'export const u = 2;\n', 'test/u.test.ts': 'export const t = 2;\n' },
        expected: 'effective',
      },
      {
        label: 'direct src/d.ts counts',
        moved: { 'src/d.ts': 'export const d = 2;\n' },
        expected: 'stale',
      },
    ],
  },
  {
    id: '6: JS alias $lib/price -> src/lib/price.ts',
    rolePaths: ['src/'],
    judged: 'src/routes/a.ts',
    withRef: "import { p } from '$lib/price';\nexport const a = p;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: { 'src/lib/price.ts': 'export const p = 1;\n' },
    checks: [
      {
        label: 'src/lib/price.ts counts',
        moved: { 'src/lib/price.ts': 'export const p = 2;\n' },
        expected: 'stale',
      },
    ],
  },
  {
    id: '7: Node bare name constants -> src/constants.ts',
    rolePaths: ['src/'],
    judged: 'src/x/a.ts',
    withRef: "import { RATE } from 'constants';\nexport const a = RATE;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/constants.ts': 'export const RATE = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'src/constants.ts counts',
        moved: { 'src/constants.ts': 'export const RATE = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '8: bare JS name db in no package.json falls back',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import { query } from 'db';\nexport const a = query;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/storage/postgres.ts': 'export const query = 1;\n',
      'docs/note.md': 'old\n',
    },
    checks: [
      {
        label: 'any role path falls back',
        moved: { 'src/storage/postgres.ts': 'export const query = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'out-of-role docs keeps',
        moved: { 'docs/note.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '9: external JS package react declared in package.json keeps',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import React from 'react';\nexport const a = React;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'package.json': JSON.stringify({ dependencies: { react: '19.0.0' } }),
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'unrelated u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '10: workspace package @acme/lib -> packages/lib/src/api.ts',
    rolePaths: ['packages/app/'],
    judged: 'packages/app/src/a.ts',
    withRef: "import { api } from '@acme/lib';\nexport const a = api;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'packages/lib/package.json': JSON.stringify({ name: '@acme/lib', main: 'dist/index.js' }),
      'packages/lib/src/api.ts': 'export const api = 1;\n',
      'packages/other/src/x.ts': 'export const x = 1;\n',
    },
    checks: [
      {
        label: 'packages/lib/src/api.ts counts',
        moved: { 'packages/lib/src/api.ts': 'export const api = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated packages/other keeps',
        moved: { 'packages/other/src/x.ts': 'export const x = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '11: Python backend/app/cart.py from app.price import p -> backend/app/price.py',
    rolePaths: ['backend/', 'app/'],
    judged: 'backend/app/cart.py',
    withRef: 'from app.price import p\nvalue = p\n',
    withoutRef: 'value = 1\n',
    baseFiles: {
      'app/price.py': 'p = 1\n',
      'backend/app/price.py': 'p = 1\n',
      'backend/app/other.py': 'o = 1\n',
    },
    checks: [
      {
        label: 'backend/app/price.py counts',
        moved: { 'backend/app/price.py': 'p = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated other.py keeps',
        moved: { 'backend/app/other.py': 'o = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '12: Python Unicode import größe -> src/größe.py',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'import größe\nvalue = 1\n',
    withoutRef: 'value = 1\n',
    baseFiles: { 'src/größe.py': 'x = 1\n', 'src/other.py': 'o = 1\n' },
    checks: [
      { label: 'src/größe.py counts', moved: { 'src/größe.py': 'x = 2\n' }, expected: 'stale' },
      {
        label: 'unrelated other.py keeps',
        moved: { 'src/other.py': 'o = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '13a: Python import json keeps tests/data/json/x.txt',
    rolePaths: ['src/', 'tests/'],
    judged: 'src/a.py',
    withRef: 'import json\nvalue = 1\n',
    withoutRef: 'value = 1\n',
    baseFiles: { 'tests/data/json/x.txt': 'old\n' },
    checks: [
      {
        label: 'tests/data/json/x.txt keeps',
        moved: { 'tests/data/json/x.txt': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '13b: Python import pytest keeps pytest.ini',
    rolePaths: ['tests/', 'pytest.ini'],
    judged: 'tests/a.py',
    withRef: 'import pytest\nvalue = 1\n',
    withoutRef: 'value = 1\n',
    baseFiles: { 'pytest.ini': '[pytest]\n' },
    checks: [
      {
        label: 'pytest.ini keeps',
        moved: { 'pytest.ini': '[pytest]\naddopts = -q\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '14: Python conftest.py above tests/unit/a.py counts',
    rolePaths: ['tests/'],
    judged: 'tests/unit/a.py',
    withRef: 'def test_ok():\n    assert True\n',
    withoutRef: 'def test_ok():\n    assert 1 == 1\n',
    baseFiles: { 'tests/conftest.py': 'x = 1\n', 'tests/other/conftest.py': 'y = 1\n' },
    checks: [
      {
        label: 'ancestor tests/conftest.py counts',
        moved: { 'tests/conftest.py': 'x = 2\n' },
        expected: 'stale',
      },
      {
        label: 'sibling tests/other/conftest.py keeps',
        moved: { 'tests/other/conftest.py': 'y = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '15: Python importlib falls back on any role path',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'import importlib\nmod = importlib.import_module("other")\n',
    withoutRef: 'value = 1\n',
    baseFiles: { 'src/unrelated.py': 'u = 1\n', 'docs/note.md': 'old\n' },
    checks: [
      {
        label: 'any role path falls back',
        moved: { 'src/unrelated.py': 'u = 2\n' },
        expected: 'stale',
      },
      {
        label: 'out-of-role docs keeps',
        moved: { 'docs/note.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '16: Go cmd/shop/main.go "x/price" -> price/calc.go',
    rolePaths: ['cmd/', 'price/'],
    judged: 'cmd/shop/main.go',
    withRef: 'package main\nimport "x/price"\nfunc main() { _ = price.Calc }\n',
    withoutRef: 'package main\nfunc main() {}\n',
    baseFiles: { 'price/calc.go': 'package price\nvar Calc = 1\n' },
    checks: [
      {
        label: 'price/calc.go counts',
        moved: { 'price/calc.go': 'package price\nvar Calc = 2\n' },
        expected: 'stale',
      },
    ],
  },
  {
    id: '17: Go same-folder price/cart.go -> price/calc.go, different-ext price/notes.md keeps',
    rolePaths: ['price/'],
    judged: 'price/cart.go',
    withRef: 'package price\nfunc Cart() int { return 1 }\n',
    withoutRef: 'package price\nfunc Cart() int { return 2 }\n',
    baseFiles: {
      'price/calc.go': 'package price\nvar Calc = 1\n',
      'price/notes.md': 'old\n',
    },
    checks: [
      {
        label: 'same-folder price/calc.go counts',
        moved: { 'price/calc.go': 'package price\nvar Calc = 2\n' },
        expected: 'stale',
      },
      {
        label: 'same-folder different-extension price/notes.md keeps',
        moved: { 'price/notes.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '18: Go cart/a.go "x/price" keeps mail/send.go',
    rolePaths: ['cart/', 'mail/', 'price/'],
    judged: 'cart/a.go',
    withRef: 'package cart\nimport "x/price"\n',
    withoutRef: 'package cart\n',
    baseFiles: { 'mail/send.go': 'package mail\nvar S = 1\n' },
    checks: [
      {
        label: 'unrelated mail/send.go keeps',
        moved: { 'mail/send.go': 'package mail\nvar S = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '19: C# Shop/Cart/Cart.cs -> ancestor Shop/Models.cs, different-ext Shop/notes.md keeps',
    rolePaths: ['Shop/'],
    judged: 'Shop/Cart/Cart.cs',
    withRef: 'namespace Shop.Cart { class Cart {} }\n',
    withoutRef: 'namespace Shop.Cart { class Cart { int x = 1; } }\n',
    baseFiles: {
      'Shop/Models.cs': 'namespace Shop { class Model {} }\n',
      'Shop/notes.md': 'old\n',
    },
    checks: [
      {
        label: 'ancestor Shop/Models.cs counts',
        moved: { 'Shop/Models.cs': 'namespace Shop { class Model { int a; } }\n' },
        expected: 'stale',
      },
      {
        label: 'ancestor different-extension Shop/notes.md keeps',
        moved: { 'Shop/notes.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '20: Kotlin import demo.pricing.total -> pricing/Extensions.kt',
    rolePaths: ['src/'],
    judged: 'src/main/kotlin/demo/cart/Cart.kt',
    withRef: 'package demo.cart\nimport demo.pricing.total\nval v = total()\n',
    withoutRef: 'package demo.cart\nval v = 1\n',
    baseFiles: {
      'src/main/kotlin/demo/pricing/Extensions.kt': 'package demo.pricing\nfun total() = 1\n',
      'src/main/kotlin/demo/mail/Mailer.kt': 'package demo.mail\nfun send() = 1\n',
    },
    checks: [
      {
        label: 'pricing/Extensions.kt counts',
        moved: {
          'src/main/kotlin/demo/pricing/Extensions.kt': 'package demo.pricing\nfun total() = 2\n',
        },
        expected: 'stale',
      },
      {
        label: 'unrelated mail/Mailer.kt keeps',
        moved: { 'src/main/kotlin/demo/mail/Mailer.kt': 'package demo.mail\nfun send() = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '21: Ruby TaxRate -> tax_rate.rb (underscore-insensitive word match)',
    rolePaths: ['app/'],
    judged: 'app/models/cart.rb',
    withRef: 'class Cart\n  def rate; TaxRate.current; end\nend\n',
    withoutRef: 'class Cart\nend\n',
    baseFiles: {
      'app/models/tax_rate.rb': 'class TaxRate; end\n',
      'app/models/mail.rb': 'class Mail; end\n',
    },
    checks: [
      {
        label: 'app/models/tax_rate.rb counts',
        moved: { 'app/models/tax_rate.rb': 'class TaxRate; def self.current; 2; end; end\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated app/models/mail.rb keeps',
        moved: { 'app/models/mail.rb': 'class Mail; def send; end; end\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '22: Rust use crate::price -> src/price/mod.rs counts, src/mail.rs keeps',
    rolePaths: ['src/'],
    judged: 'src/cart.rs',
    withRef: 'use crate::price;\npub fn total() -> i32 { price::ONE }\n',
    withoutRef: 'pub fn total() -> i32 { 1 }\n',
    baseFiles: {
      'src/price/mod.rs': 'pub const ONE: i32 = 1;\n',
      'src/mail.rs': 'pub fn send() {}\n',
    },
    checks: [
      {
        label: 'src/price/mod.rs counts',
        moved: { 'src/price/mod.rs': 'pub const ONE: i32 = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/mail.rs keeps',
        moved: { 'src/mail.rs': 'pub fn send() { let _ = 1; }\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '23: JS reference hitting a tracked symlink falls back',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import './price.ts';\nexport const a = 1;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: { 'src/real-target.ts': 'export const p = 1;\n', 'docs/note.md': 'old\n' },
    symlink: { path: 'src/price.ts', targetPath: 'src/real-target.ts' },
    checks: [
      {
        label: 'any role path falls back via symlink',
        moved: { 'src/real-target.ts': 'export const p = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'out-of-role docs keeps',
        moved: { 'docs/note.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '24: JS ../outside.ts and ../outside-lib outside role count, docs/a.md and docs/outside.md keep',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import '../outside.ts';\nimport '../outside-lib';\nexport const a = 1;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'outside.ts': 'export const o = 1;\n',
      'outside-lib/core.ts': 'export const c = 1;\n',
      'docs/a.md': 'old\n',
      'docs/outside.md': 'old\n',
    },
    checks: [
      {
        label: 'outside.ts counts',
        moved: { 'outside.ts': 'export const o = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'outside-lib/core.ts counts via relative dir',
        moved: { 'outside-lib/core.ts': 'export const c = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated docs/a.md keeps',
        moved: { 'docs/a.md': 'new\n' },
        expected: 'effective',
      },
      {
        label: 'out-of-role docs/outside.md keeps (Point 5)',
        moved: { 'docs/outside.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '24b: Python relative import outside role counts, unrelated outside keeps',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'from ..shared import util\nvalue = util\n',
    withoutRef: 'value = 1\n',
    baseFiles: {
      'shared/util.py': 'util = 1\n',
      'shared/other.py': 'other = 1\n',
    },
    checks: [
      {
        label: 'shared/util.py counts via relative Python import',
        moved: { 'shared/util.py': 'util = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated shared/other.py keeps',
        moved: { 'shared/other.py': 'other = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '26a: Python import after compound header on same line counts',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'enabled = True\nif enabled: from shop.price import p\n',
    withoutRef: 'enabled = True\n',
    baseFiles: {
      'src/shop/price.py': 'p = 1\n',
      'src/u.py': 'u = 1\n',
    },
    checks: [
      {
        label: 'src/shop/price.py counts after if header',
        moved: { 'src/shop/price.py': 'p = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/u.py keeps',
        moved: { 'src/u.py': 'u = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '26b: Python import after assignment and semicolon counts',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'x = "#"; import shop.price\n',
    withoutRef: 'x = "#"\n',
    baseFiles: {
      'src/shop/price.py': 'p = 1\n',
      'src/u.py': 'u = 1\n',
    },
    checks: [
      {
        label: 'src/shop/price.py counts after semicolon',
        moved: { 'src/shop/price.py': 'p = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/u.py keeps',
        moved: { 'src/u.py': 'u = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '26c: unclassified Python import falls back, while comments/docstrings keep',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'bad import shop.price\n',
    withoutRef: '# import shop.price\n"""from shop.price import p"""\nvalue = 1\n',
    baseFiles: {
      'src/shop/price.py': 'p = 1\n',
      'src/u.py': 'u = 1\n',
      'docs/note.md': 'old\n',
    },
    checks: [
      {
        label: 'unclassified import falls back on in-role file',
        moved: { 'src/u.py': 'u = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unclassified import keeps out-of-role docs',
        moved: { 'docs/note.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '27: Python one-component full module import price counts root price.py outside role',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'import price\nvalue = price.p\n',
    withoutRef: 'label = "price"\nprice = 1\n',
    baseFiles: {
      'price.py': 'p = 1\n',
      'other.py': 'o = 1\n',
    },
    checks: [
      {
        label: 'root price.py outside role counts for import price',
        moved: { 'price.py': 'p = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated root other.py keeps',
        moved: { 'other.py': 'o = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '28a: string path suffix data/rates.json counts in role, other.json keeps',
    rolePaths: ['data/', 'src/'],
    judged: 'src/a.ts',
    withRef: "export const text = readFileSync('data/rates.json');\n",
    withoutRef: 'export const text = "";\n',
    baseFiles: {
      'data/rates.json': '{"r":1}\n',
      'data/other.json': '{"o":1}\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'data/rates.json counts via string path suffix',
        moved: { 'data/rates.json': '{"r":2}\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated data/other.json keeps',
        moved: { 'data/other.json': '{"o":2}\n' },
        expected: 'effective',
      },
      {
        label: 'unrelated src/u.ts keeps',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '28b: string suffix stays in role (read package.json keeps docs/package.json outside role)',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "export const pkg = read('package.json');\n",
    withoutRef: 'export const pkg = "";\n',
    baseFiles: {
      'src/package.json': '{"name":"a"}\n',
      'docs/package.json': '{"name":"docs"}\n',
    },
    checks: [
      {
        label: 'in-role src/package.json counts',
        moved: { 'src/package.json': '{"name":"b"}\n' },
        expected: 'stale',
      },
      {
        label: 'out-of-role docs/package.json keeps (Point 5)',
        moved: { 'docs/package.json': '{"name":"docs2"}\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '29: module name in string shop.price (importorskip) counts src/shop/price.py, unrelated keeps',
    rolePaths: ['src/', 'tests/'],
    judged: 'tests/a.py',
    withRef: "mod = pytest.importorskip('shop.price')\n",
    withoutRef: 'mod = None\n',
    baseFiles: {
      'src/shop/price.py': 'p = 1\n',
      'src/shop/other.py': 'o = 1\n',
    },
    checks: [
      {
        label: 'src/shop/price.py counts via string module suffix',
        moved: { 'src/shop/price.py': 'p = 2\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/shop/other.py keeps',
        moved: { 'src/shop/other.py': 'o = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '30a: Rust use crate::init::run counts src/init.rs (generic stems stand for self and folder)',
    rolePaths: ['src/'],
    judged: 'src/cart.rs',
    withRef: 'use crate::init::run;\npub fn go() { run(); }\n',
    withoutRef: 'pub fn go() {}\n',
    baseFiles: {
      'src/init.rs': 'pub fn run() {}\n',
      'src/other.rs': 'pub fn other() {}\n',
    },
    checks: [
      {
        label: 'src/init.rs counts by own stem',
        moved: { 'src/init.rs': 'pub fn run() { let _ = 1; }\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/other.rs keeps',
        moved: { 'src/other.rs': 'pub fn other() { let _ = 1; }\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '30b: Python __init__.py stands for its folder only, not for the word init',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'from other import init\nvalue = init\n',
    withoutRef: 'value = 1\n',
    baseFiles: {
      'src/other/__init__.py': 'init = 1\n',
      'src/shop/__init__.py': 'shop = 1\n',
    },
    checks: [
      {
        label: 'src/other/__init__.py counts via folder name other',
        moved: { 'src/other/__init__.py': 'init = 2\n' },
        expected: 'stale',
      },
      {
        label: 'src/shop/__init__.py keeps despite word init',
        moved: { 'src/shop/__init__.py': 'shop = 2\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '31: JS split(".") keeps neighbour while import "." counts index.ts and keeps neighbour',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import x from '.';\nexport const parts = name.split('.');\n",
    withoutRef: "export const parts = name.split('.');\n",
    baseFiles: {
      'src/index.ts': 'export default 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'src/index.ts counts for import "."',
        moved: { 'src/index.ts': 'export default 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/u.ts keeps for both split(".") and import "."',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '32a: JS relative ./types.ts does not match types.ts in another package',
    rolePaths: ['packages/'],
    judged: 'packages/a/src/a.ts',
    withRef: "import './types.ts';\nexport const a = 1;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'packages/a/src/types.ts': 'export type A = 1;\n',
      'packages/b/src/types.ts': 'export type B = 1;\n',
    },
    checks: [
      {
        label: 'own packages/a/src/types.ts counts',
        moved: { 'packages/a/src/types.ts': 'export type A = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'other package packages/b/src/types.ts keeps',
        moved: { 'packages/b/src/types.ts': 'export type B = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '32b: JS relative import below a symlinked folder falls back on role change',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "import { p } from './lib/price';\nexport const a = p;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'shared/price.ts': 'export const p = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
      'docs/note.md': 'old\n',
    },
    symlink: { path: 'src/lib', targetPath: 'shared/price.ts' },
    checks: [
      {
        label: 'in-role src/u.ts falls back via ancestor symlink src/lib',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'out-of-role docs/note.md keeps',
        moved: { 'docs/note.md': 'new\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '33: import.meta.url and vi.mock count their string targets and keep unrelated neighbours',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: "const w = new URL('./worker.ts', import.meta.url);\nvi.mock('./price');\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'src/worker.ts': 'export const w = 1;\n',
      'src/price.ts': 'export const p = 1;\n',
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'src/worker.ts counts via relative string',
        moved: { 'src/worker.ts': 'export const w = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'src/price.ts counts via vi.mock relative string',
        moved: { 'src/price.ts': 'export const p = 2;\n' },
        expected: 'stale',
      },
      {
        label: 'unrelated src/u.ts keeps (no blanket fallback)',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
];

// Row 25: run every row with the reference on base-only AND on candidate-only.
for (const row of acceptanceRows) {
  test(`QA reference row ${row.id}`, async (t) => {
    const rowOptions = {
      version: 8,
      extra: { qa: { required: [{ role: 'qa', paths: [...row.rolePaths].sort() }] } },
    } as const;
    const rowConfig = configOf(rowOptions);
    const repo = gateRepository(t, {
      config: rowOptions,
      baseFiles: { ...row.baseFiles, [row.judged]: row.withoutRef },
      delivery: {},
    });
    let anchor = repo.base;
    if (row.symlink) {
      repo.run('checkout', '--quiet', '--detach', repo.base);
      const linkBlob = repo.run('hash-object', '-w', row.symlink.targetPath);
      repo.run('update-index', '--add', '--cacheinfo', `120000,${linkBlob},${row.symlink.path}`);
      repo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add tracked symlink');
      repo.run('reset', '--quiet', '--hard', 'HEAD');
      anchor = repo.run('rev-parse', 'HEAD');
    }
    for (const side of ['base-only', 'candidate-only'] as const) {
      const baseCommit =
        side === 'base-only' ? repo.commitOn(anchor, { [row.judged]: row.withRef }) : anchor;
      const headCommit =
        side === 'base-only'
          ? repo.commitOn(baseCommit, { [row.judged]: `${row.withoutRef}// edited\n` })
          : repo.commitOn(baseCommit, { [row.judged]: row.withRef });
      const plan = original(baseCommit);
      const order = plan.record.binding.request;
      for (const check of row.checks) {
        const movedBase = repo.commitOn(baseCommit, check.moved);
        const mergedHead = repo.mergeOf(movedBase, headCommit);
        const [entry] = await qaResults(
          repo.git,
          { base: movedBase, head: mergedHead },
          rowConfig,
          order,
          [plan],
        );
        assert.equal(
          entry?.validity.status,
          check.expected,
          `Row ${row.id} (${side}) — ${check.label}`,
        );
      }
    }
  });
}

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

  // 1b. Binary (NUL byte) or invalid UTF-8 judged file on one side only falls back, while
  // absence on one side (newly added text file) and unrelated Python text names keep.
  const binRepo = gateRepository(t, {
    config: options,
    baseFiles: {
      'src/a.py': 'label = "price"\nprice = 1\n',
      'src/u.py': 'u = 1\n',
      'price.py': 'p = 1\n',
      'docs/note.md': 'old\n',
    },
    delivery: {},
  });
  // Mere name in unrelated Python text must not match root price.py.
  const plainHead = binRepo.commitOn(binRepo.base, {
    'src/a.py': 'label = "price"\nprice = 2\n# import price\n"""from price import p"""\n',
  });
  const plainPlan = original(binRepo.base);
  const movedRootPrice = binRepo.commitOn(binRepo.base, { 'price.py': 'p = 2\n' });
  const [plainEntry] = await qaResults(
    binRepo.git,
    { base: movedRootPrice, head: binRepo.mergeOf(movedRootPrice, plainHead) },
    config,
    plainPlan.record.binding.request,
    [plainPlan],
  );
  assert.equal(plainEntry?.validity.status, 'effective', 'mere name in Python text keeps');

  // Absence on base (newly added text file on head) is not unreadable and keeps unrelated src/u.py.
  const addedHead = binRepo.commitOn(binRepo.base, { 'src/added.py': 'value = 1\n' });
  const movedU = binRepo.commitOn(binRepo.base, { 'src/u.py': 'u = 2\n' });
  const [addedEntry] = await qaResults(
    binRepo.git,
    { base: movedU, head: binRepo.mergeOf(movedU, addedHead) },
    config,
    plainPlan.record.binding.request,
    [plainPlan],
  );
  assert.equal(addedEntry?.validity.status, 'effective', 'absent on base, text on head keeps');

  const commitRawBlob = (parent: string, path: string, bytes: Buffer) => {
    binRepo.run('checkout', '--quiet', '--detach', parent);
    writeFileSync(join(binRepo.git.repository, path), bytes);
    binRepo.run('add', path);
    binRepo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Raw blob ${path}`);
    return binRepo.run('rev-parse', 'HEAD');
  };
  for (const [kind, rawBytes] of [
    ['NUL byte', Buffer.from('plain\0binary')],
    ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0x61, 0x0a])],
  ] as const) {
    for (const side of ['base-unreadable', 'head-unreadable'] as const) {
      const baseCommit =
        side === 'base-unreadable'
          ? commitRawBlob(binRepo.base, 'src/a.py', rawBytes)
          : binRepo.base;
      const headCommit =
        side === 'base-unreadable'
          ? binRepo.commitOn(baseCommit, { 'src/a.py': 'value = 2\n' })
          : commitRawBlob(baseCommit, 'src/a.py', rawBytes);
      const sidePlan = original(baseCommit);
      for (const [label, upstream, expected] of [
        [`${kind} (${side}) with in-scope src/u.py`, { 'src/u.py': 'u = 3\n' }, 'stale'],
        [`${kind} (${side}) with out-of-scope docs`, { 'docs/note.md': 'new\n' }, 'effective'],
      ] as const) {
        const movedBase = binRepo.commitOn(baseCommit, upstream);
        const [entry] = await qaResults(
          binRepo.git,
          { base: movedBase, head: binRepo.mergeOf(movedBase, headCommit) },
          config,
          sidePlan.record.binding.request,
          [sidePlan],
        );
        assert.equal(entry?.validity.status, expected, label);
      }
    }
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

  // 4. Dynamic loaders, template ${...}, string // before import(name), and data-file suffix reference.
  for (const [label, content, expectedInScope] of [
    [
      'template ${...} in import',
      'export const load = (n: string) => import(`./${n}.ts`);\n',
      'stale',
    ],
    [
      'dynamic import behind // in string',
      'const url = "http://x"; const m = import(name);\n',
      'stale',
    ],
    ['import.meta.globEager loader', 'const mods = import.meta.globEager("./*.ts");\n', 'stale'],
    [
      'createRequire loader',
      'import { createRequire } from "node:module"; const r = createRequire(import.meta.url);\n',
      'stale',
    ],
    ['static backtick import twin', 'export const load = () => import(`./d.ts`);\n', 'effective'],
    [
      'plain // URL string twin',
      'const url = "http://example.com"; export const a = url;\n',
      'effective',
    ],
  ] as const) {
    const dynRepo = gateRepository(t, {
      config: options,
      baseFiles: {
        'src/a.ts': content,
        'src/d.ts': 'export const d = 1;\n',
        'src/u.ts': 'export const u = 1;\n',
      },
      delivery: { 'src/a.ts': `${content}// edit\n` },
    });
    const dynPlan = original(dynRepo.base);
    const dynBase = dynRepo.commitOn(dynRepo.base, { 'src/u.ts': 'export const u = 2;\n' });
    const [dynEntry] = await qaResults(
      dynRepo.git,
      { base: dynBase, head: dynRepo.mergeOf(dynBase, dynRepo.head) },
      config,
      dynPlan.record.binding.request,
      [dynPlan],
    );
    assert.equal(dynEntry?.validity.status, expectedInScope, label);
  }
});
