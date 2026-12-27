import assert from 'node:assert/strict';
import test from 'node:test';
import { qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import { configOf, received, roleResult } from './support/world.ts';

const original = (base: string) => received(roleResult({ base, head: base }));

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
    withRef:
      "import React from 'react';\nimport { jsx } from 'react/jsx-runtime';\nimport fs from 'node:fs';\nimport path from 'path';\nexport const a = [React, jsx, fs, path];\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'package.json': JSON.stringify({ dependencies: { react: '19.0.0' } }),
      'src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'unrelated u.ts keeps with declared pkg, subpath, node:fs and path built-ins',
        moved: { 'src/u.ts': 'export const u = 2;\n' },
        expected: 'effective',
      },
    ],
  },
  {
    id: '9b: nested tracked package.json declared dependency keeps',
    rolePaths: ['packages/app/'],
    judged: 'packages/app/src/a.ts',
    withRef: "import z from 'zod';\nexport const a = z;\n",
    withoutRef: 'export const a = 1;\n',
    baseFiles: {
      'packages/app/package.json': JSON.stringify({
        name: 'app',
        dependencies: { zod: '3.0.0' },
      }),
      'packages/app/src/u.ts': 'export const u = 1;\n',
    },
    checks: [
      {
        label: 'unrelated u.ts keeps for nested package.json dependency',
        moved: { 'packages/app/src/u.ts': 'export const u = 2;\n' },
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
    id: '15b: Python __import__ and JS require(target) fall back to base-path rule on both sides',
    rolePaths: ['src/'],
    judged: 'src/a.py',
    withRef: 'mod = __import__(name)\n',
    withoutRef: 'value = 1\n',
    baseFiles: { 'src/unrelated.py': 'u = 1\n', 'docs/note.md': 'old\n' },
    checks: [
      {
        label: 'in-role move falls back',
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
    id: '15c: JS computed require(target) falls back to base-path rule on both sides',
    rolePaths: ['src/'],
    judged: 'src/a.ts',
    withRef: 'export const load = (target: string) => require(target);\n',
    withoutRef: 'export const a = 1;\n',
    baseFiles: { 'src/unrelated.ts': 'export const u = 1;\n', 'docs/note.md': 'old\n' },
    checks: [
      {
        label: 'in-role move falls back',
        moved: { 'src/unrelated.ts': 'export const u = 2;\n' },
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
