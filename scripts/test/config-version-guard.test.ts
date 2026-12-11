// No tool under `scripts/` or `.githooks/` gates on one configuration version: a configuration's
// `schemaVersion` is compared as "this version or later", never with a single number by `===`,
// `!==`, `==` or `!=` (`packages/` has its own guard in `packages/schema/test/config-v6.test.ts`).
// What separates a configuration from a record: the record versions these tools check are 1 and 2,
// while every configuration gate is version 3 or later. An exact comparison with a number of 3 or more
// is therefore a configuration gate, unless `RECORD_CHECKS` names it as a record's check with its
// reason (none today).
//
// Every file below the two folders is read, whatever its name or extension; a file with a NUL byte is
// binary and skipped. The whole text is matched, so a comparison may span lines. A version read is
// the name, or a bracket access with any quote, with parentheses around it, and the number may stand
// on either side. The twin plants each form in a scratch tree, beside a record check and a file
// outside the folders; the guard finds the planted configuration checks only.
//
// The guard is a tripwire for the pattern class that happened, not a proof: a version read into
// another name and compared there (`const v = config.schemaVersion`, then `v !== 6`) is outside it.
// The tools' own tests and the counter-test cover their decisions.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FOLDERS = ['scripts', '.githooks'];
/** The lowest number an exact comparison with which counts as a configuration gate. */
const FIRST_CONFIGURATION_GATE = 3;
/** Exact checks of a record's version of 3 or more, by `file:line`, each with its reason. */
const RECORD_CHECKS: ReadonlyMap<string, string> = new Map();

const NAME = ['schema', 'Version'].join('');
const OPERATOR = String.raw`(?:===|!==|==|!=)`;
const NUMBER = String.raw`(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)`;
// The version read: the name as an identifier or member, or a bracket access with any quote.
const READ = String.raw`(?:\b${NAME}\b|\[\s*(?:'${NAME}'|"${NAME}"|\x60${NAME}\x60)\s*\])`;
// Whitespace, newlines included, and parentheses around either side.
const GAP = String.raw`[\s()]*`;
// The read first, then the number; or the number first, then an expression that ends in the read.
const READ_FIRST = new RegExp(`${READ}${GAP}${OPERATOR}${GAP}${NUMBER}`, 'gu');
const NUMBER_FIRST = new RegExp(
  `${NUMBER}${GAP}${OPERATOR}${GAP}(?:[\\w$.?]|\\s|\\[\\s*['"\\x60]\\w+['"\\x60]\\s*\\])*?${READ}`,
  'gu',
);

/** Every file below `folder`, without `node_modules`. */
function filesBelow(root: string, folder: string): string[] {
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
      else if (entry.isFile()) out.push(path);
    }
  };
  walk(join(root, folder));
  return out;
}

/** The line number of a text position. */
const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

/** Every exact comparison of a `schemaVersion` with a number from 3, as `file:line`. */
export function exactVersionGates(root: string): string[] {
  const found: string[] = [];
  for (const folder of FOLDERS)
    for (const file of filesBelow(root, folder)) {
      const bytes = readFileSync(file);
      if (bytes.includes(0)) continue;
      const text = bytes.toString('utf8');
      for (const pattern of [READ_FIRST, NUMBER_FIRST])
        for (const match of text.matchAll(pattern)) {
          if (Number(match[1]) < FIRST_CONFIGURATION_GATE) continue;
          const place = `${relative(root, file).split('\\').join('/')}:${lineAt(text, match.index)}`;
          if (!RECORD_CHECKS.has(place)) found.push(place);
        }
    }
  return [...new Set(found)].sort();
}

test('no tool under scripts/ or .githooks/ compares a configuration version with one number', () => {
  assert.deepEqual(exactVersionGates(ROOT), []);
});

test('twin: every planted form of an exact configuration check is found; a record check, a later-or-equal check and a file outside the folders are not', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'config-version-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const plant = (path: string, lines: readonly string[]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), `${lines.join('\n')}\n`);
  };
  plant('scripts/forms.ts', [
    `if (config.${NAME} !== 6) throw new Error('one line');`, // 1
    `if (config.${NAME}`, // 2: split across lines, each operator
    `  === 6) {}`,
    `if (config.${NAME}`, // 4
    `  !== 6) {}`,
    `if (config.${NAME}`, // 6
    `  == 6) {}`,
    `if (config.${NAME}`, // 8
    `  != 6) {}`,
    `if (config['${NAME}'] !== 5) {}`, // 10: bracket access, each quote
    `if (config["${NAME}"] !== 5) {}`, // 11
    `if (config[\`${NAME}\`] !== 5) {}`, // 12
    `if ((config.${NAME}) !== 6) {}`, // 13: parenthesized read
    `if (5 === (base.${NAME})) {}`, // 14: the number first, parenthesized read
    `if (6 !==`, // 15: the number first, split
    `  config['${NAME}']) {}`,
    `if (head.${NAME} !== 2) {}`, // 17: a record version: allowed
    `if (config.${NAME} >= 5) {}`, // 18: later or equal: allowed
  ]);
  plant('scripts/planted', [`node -e "process.exit(c.${NAME} == 4 ? 0 : 1)"`]);
  plant('.githooks/planted.sh', [`[ "$(jq .${NAME} c.json)" != 5 ] || exit 1`, `x.${NAME} != 7`]);
  plant('.githooks/lib/planted.mjs', [`export const gate = (base) => 5 === base.${NAME};`]);
  plant('docs/planted.ts', [`if (config.${NAME} !== 6) throw new Error('outside the tools');`]);
  writeFileSync(join(root, 'scripts', 'binary.bin'), Buffer.from(`\u0000config.${NAME} !== 6`));
  assert.deepEqual(exactVersionGates(root), [
    '.githooks/lib/planted.mjs:1',
    '.githooks/planted.sh:2',
    'scripts/forms.ts:1',
    'scripts/forms.ts:10',
    'scripts/forms.ts:11',
    'scripts/forms.ts:12',
    'scripts/forms.ts:13',
    'scripts/forms.ts:14',
    'scripts/forms.ts:15',
    'scripts/forms.ts:2',
    'scripts/forms.ts:4',
    'scripts/forms.ts:6',
    'scripts/forms.ts:8',
    'scripts/planted:1',
  ]);
});
