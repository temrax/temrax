// Guard: a module under a `test/**/support/` folder never registers test cases.
//
// Node's JUnit reporter names the file that registered a case as the case's file. A support module
// that calls `test()`, `describe()` or `t.test()` makes its cases belong to a file that is no test
// file of any step, and the node runner of `temrax verify` refuses that evidence as `foreign_file`
// (the whole suite then ends `no_results`). The runner rule is right; the registration belongs in
// the test files, and the support modules only hold the expected states, fixtures and checks.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-5.9';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceExtension = /\.(?:[cm]?[jt]s)$/;
const skipped = new Set(['node_modules', '.git']);
const registrars = new Set(['test', 'describe', 'it', 'suite']);
const modifiers = new Set(['skip', 'todo', 'only']);

function nodeTestSpecifier(node) {
  return ts.isStringLiteralLike(node) && node.text.replace(/^node:/, '') === 'test';
}

/**
 * Every place where the module (source text of a file named `name`) registers test cases or
 * imports the means to do so. Type-only imports from `node:test` are fine: they register nothing.
 */
function registrations(text, name) {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const report = (node, what) => {
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    found.push(`${name}:${line + 1}: ${what}`);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && nodeTestSpecifier(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const values =
        !clause ||
        (!clause.isTypeOnly &&
          (clause.name !== undefined ||
            (named !== undefined &&
              (ts.isNamespaceImport(named) || named.elements.some((item) => !item.isTypeOnly)))));
      if (values) report(node, 'imports values from node:test');
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      nodeTestSpecifier(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      report(node, 'exports from node:test');
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isLoader =
        node.arguments.length > 0 &&
        nodeTestSpecifier(node.arguments[0]) &&
        (callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === 'require'));
      if (isLoader) report(node, 'loads node:test');
      if (ts.isPropertyAccessExpression(callee) && node.arguments.length >= 2) {
        const member = callee.name.text;
        const receiver = callee.expression;
        const registers =
          registrars.has(member) ||
          (modifiers.has(member) &&
            ts.isPropertyAccessExpression(receiver) &&
            registrars.has(receiver.name.text));
        if (registers) report(node, `registers a test through .${member}(...)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function supportFolders(folder, insideTest = false, found = []) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || skipped.has(entry.name)) continue;
    const path = join(folder, entry.name);
    const inTest = insideTest || entry.name === 'test';
    if (inTest && entry.name === 'support') found.push(path);
    else supportFolders(path, inTest, found);
  }
  return found;
}

function sourceFiles(folder, found = []) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (sourceExtension.test(entry.name)) found.push(path);
  }
  return found;
}

test('no support module under test/**/support registers a test case', () => {
  const folders = supportFolders(root);
  const names = folders.map((folder) => relative(root, folder).split(sep).join('/'));
  // The scan must really reach the folders it is meant to guard.
  for (const expected of [
    'packages/verify/test/support',
    'packages/slots/test/support',
    'packages/cli/test/support',
  ]) {
    assert.ok(names.includes(expected), `${expected} is scanned`);
  }
  const files = folders.flatMap((folder) => sourceFiles(folder));
  assert.ok(files.length >= 20, `${files.length} support modules scanned`);
  const found = files.flatMap((file) =>
    registrations(readFileSync(file, 'utf8'), relative(root, file).split(sep).join('/')),
  );
  assert.deepEqual(found, []);
});

test('the guard recognises a support module that registers cases', () => {
  const hits = {
    'a value import of test': `import { test, type TestContext } from 'node:test';\nexport const x = 1;\n`,
    'a default import': `import test from 'node:test';\n`,
    'a namespace import': `import * as runner from 'node:test';\n`,
    'a side-effect import': `import 'node:test';\n`,
    'describe imported alone': `import { describe } from 'node:test';\n`,
    'a hook imported alone': `import { after } from 'node:test';\n`,
    'a re-export': `export { test } from 'node:test';\n`,
    'a dynamic import': `export const load = () => import('node:test');\n`,
    'a require call': `const runner = require('node:test');\n`,
    'a subtest in a helper': `import type { TestContext } from 'node:test';
export async function step(t: TestContext, key: string, act: () => Promise<void>) {
  await t.test(key, async () => {
    await act();
  });
}\n`,
    'a suite in a helper': `export function suite(t) { t.describe('x', () => {}); }\n`,
    'a case with a modifier': `export function later(t) { t.test.skip('x', () => {}); }\n`,
    'a case under another name': `export function more(context) { return context.it('x', async () => {}); }\n`,
  };
  for (const [label, text] of Object.entries(hits)) {
    assert.notDeepEqual(registrations(text, 'support/probe.ts'), [], label);
  }
});

test('the guard accepts what a support module may do', () => {
  const clean = {
    'type-only imports': `import type { TestContext } from 'node:test';\nimport { type TestContext as T } from 'node:test';\n`,
    'a hook on the running context': `import type { TestContext } from 'node:test';
export function folder(t: TestContext) { t.after(() => {}); }\n`,
    'a pattern test': `export const looksRight = (text: string) => /^x+$/.test(text);\n`,
    'a matcher with one argument': `export const hit = (match: { test(s: string): boolean }, s: string) => match.test(s);\n`,
    'assertions and plain functions': `import assert from 'node:assert/strict';\nexport const check = () => assert.ok(true);\n`,
  };
  for (const [label, text] of Object.entries(clean)) {
    assert.deepEqual(registrations(text, 'support/probe.ts'), [], label);
  }
});
