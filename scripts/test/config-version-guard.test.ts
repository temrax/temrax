// No tool under `scripts/` or `.githooks/` gates on one configuration version: a configuration's
// `schemaVersion` is compared as "this version or later", never with a single number by `===`,
// `!==`, `==` or `!=` (`packages/` has its own guard in `packages/schema/test/config-v6.test.ts`).
// What separates a configuration from a record: the record versions these tools check are 1 and 2,
// while every configuration gate is version 3 or later. An exact comparison with a number of 3 or more
// is therefore a configuration gate, unless `RECORD_CHECKS` names it as a record's check with its
// reason (none today). The twin plants exact configuration checks in a scratch tree and a record
// check beside them; the guard finds the planted configuration checks only.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FOLDERS = ['scripts', '.githooks'];
const SOURCE = /\.(?:[cm]?ts|[cm]?js)$/u;
/** The lowest number an exact comparison with which counts as a configuration gate. */
const FIRST_CONFIGURATION_GATE = 3;
/** Exact checks of a record's version of 3 or more, by `file:line`, each with its reason. */
const RECORD_CHECKS: ReadonlyMap<string, string> = new Map();

const OPERATOR = String.raw`(?:===|!==|==|!=)`;
const NUMBER = String.raw`(\d+(?:\.\d+)?)`;
// A version read compared with a number, the read first or the number first.
const VERSION_FIRST = new RegExp(String.raw`\bschemaVersion\s*${OPERATOR}\s*${NUMBER}`, 'gu');
const NUMBER_FIRST = new RegExp(
  String.raw`${NUMBER}\s*${OPERATOR}\s*[\w$.?]*\bschemaVersion\b`,
  'gu',
);

function sourcesBelow(root: string, folder: string): string[] {
  const out: string[] = [];
  const walk = (directory: string) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      // Hook entry files carry no extension.
      else if (SOURCE.test(entry.name) || (folder === '.githooks' && !entry.name.includes('.')))
        out.push(path);
    }
  };
  walk(join(root, folder));
  return out;
}

/** Every exact comparison of a `schemaVersion` with a number from 3, as `file:line`. */
export function exactVersionGates(root: string): string[] {
  const found: string[] = [];
  for (const folder of FOLDERS)
    for (const file of sourcesBelow(root, folder)) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        for (const pattern of [VERSION_FIRST, NUMBER_FIRST])
          for (const match of line.matchAll(pattern)) {
            if (Number(match[1]) < FIRST_CONFIGURATION_GATE) continue;
            const place = `${relative(root, file).split('\\').join('/')}:${index + 1}`;
            if (!RECORD_CHECKS.has(place)) found.push(place);
          }
      });
    }
  return [...new Set(found)].sort();
}

test('no tool under scripts/ or .githooks/ compares a configuration version with one number', () => {
  assert.deepEqual(exactVersionGates(ROOT), []);
});

test('twin: planted exact configuration checks are found; a record check beside them is not', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'config-version-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plant = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  // Built at run time, so this file holds no exact check itself.
  const version = ['schema', 'Version'].join('');
  plant(
    'scripts/planted.ts',
    [
      `if (config.${version} !== 6) throw new Error('planted');`,
      `if (head.${version} !== 2) throw new Error('a record version');`,
      `const ok = config.${version} >= 5;`,
    ].join('\n'),
  );
  plant('.githooks/lib/planted.mjs', `export const gate = (base) => 5 === base.${version};\n`);
  plant('.githooks/pre-planted', `node -e "process.exit(c.${version} == 4 ? 0 : 1)"\n`);
  plant('docs/planted.ts', `if (config.${version} !== 6) throw new Error('outside the tools');\n`);
  assert.deepEqual(exactVersionGates(root), [
    '.githooks/lib/planted.mjs:1',
    '.githooks/pre-planted:1',
    'scripts/planted.ts:1',
  ]);
});
