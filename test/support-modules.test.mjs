// Guard: a module under a `test/**/support/` folder never registers test cases.
//
// Node's JUnit reporter names the file that registered a case as the case's file. A support module
// that calls `test()`, `describe()` or `t.test()` makes its cases belong to a file that is no test
// file of any step, and the node runner of `temrax verify` refuses that evidence as `foreign_file`
// (the whole suite then ends `no_results`). The runner rule is right; the registration belongs in
// the test files, and the support modules only hold the expected states, fixtures and checks.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript-5.9';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceExtension = /\.(?:[cm]?[jt]s)$/;
const skipped = new Set(['node_modules', '.git']);
const registrars = new Set(['test', 'describe', 'it', 'suite']);
const modifiers = new Set(['skip', 'todo', 'only']);
const handOvers = new Set(['bind', 'call', 'apply']);
const contextType = /\b(?:Test|Suite)Context\b/;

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
  // Names declared with a test context type: they hold the registrars of a running test.
  const contexts = new Set();
  const collect = (node) => {
    const typed =
      (ts.isParameter(node) ||
        ts.isVariableDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertySignature(node)) &&
      node.type !== undefined &&
      ts.isIdentifier(node.name);
    if (typed && contextType.test(node.type.getText(source))) contexts.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const isContext = (expression) => ts.isIdentifier(expression) && contexts.has(expression.text);
  const memberName = (node) =>
    ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : null;
  // The registrar an access names (`.test`, `['it']`, `.test.skip`) and the object it is taken from.
  const registrarAccess = (node) => {
    const name = memberName(node);
    if (name === null) return null;
    if (registrars.has(name)) return { name, base: node.expression };
    const inner = node.expression;
    const innerName = modifiers.has(name) ? memberName(inner) : null;
    if (innerName !== null && registrars.has(innerName)) {
      return { name: `${innerName}.${name}`, base: inner.expression };
    }
    return null;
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
    } else if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const found = registrarAccess(node);
      if (found !== null) {
        const parent = node.parent;
        const called = ts.isCallExpression(parent) && parent.expression === node;
        const handedOn =
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          handOvers.has(parent.name.text);
        const modified =
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          modifiers.has(parent.name.text);
        if (called) {
          // Two or more arguments register a case; one argument is a pattern test.
          if (parent.arguments.length >= 2)
            report(node, `registers a test through .${found.name}(...)`);
        } else if (handedOn) {
          report(node, `binds the registrar .${found.name}`);
        } else if (!modified && isContext(found.base)) {
          // The registrar of a test context stored, passed on or taken out: it is called later.
          report(node, `hands on the registrar .${found.name} of a test context`);
        }
      }
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      const declaration = node.parent.parent;
      const owner = ts.isVariableDeclaration(declaration)
        ? (declaration.initializer ?? null)
        : ts.isParameter(declaration) && declaration.type !== undefined
          ? declaration.type
          : null;
      const fromContext =
        owner !== null &&
        (ts.isIdentifier(owner)
          ? contexts.has(owner.text)
          : contextType.test(owner.getText(source)));
      if (
        fromContext &&
        (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) &&
        registrars.has(key.text)
      ) {
        report(node, `takes the registrar ${key.text} out of a test context`);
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
    if (entry.isDirectory()) {
      if (!skipped.has(entry.name)) sourceFiles(path, found);
    } else if (sourceExtension.test(entry.name)) found.push(path);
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
    'a bound registrar': `import type { TestContext } from 'node:test';
export async function rows(context: TestContext): Promise<void> {
  const subtest = context.test.bind(context);
  await subtest('row', async () => {});
}
`,
    'a stored registrar': `export function rows(t: TestContext) { const sub = t.test; return sub('row', async () => {}); }
`,
    'a registrar handed on': `export function rows(t: TestContext, register: Function) { register(t.test); }
`,
    'a registrar taken out of the context': `export function rows(t: TestContext) { const { test: sub } = t; return sub('row', async () => {}); }
`,
    'a registrar under a string key': `export function rows(t: TestContext) { return t['test']('row', async () => {}); }
`,
    'a bound modifier': `export function rows(t) { const sub = t.test.skip.bind(t); return sub('row', () => {}); }
`,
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
    'data members named like registrars': `export const request = { describe: 1 };
export const text = (r: { describe: string }, f: (x: string) => void) => f(r.describe);
export const { describe: kept } = request;
`,
    'assertions and plain functions': `import assert from 'node:assert/strict';\nexport const check = () => assert.ok(true);\n`,
  };
  for (const [label, text] of Object.entries(clean)) {
    assert.deepEqual(registrations(text, 'support/probe.ts'), [], label);
  }
});

test('the guard does not read installed dependencies below a support folder', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-support-guard-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(join(folder, 'fixture', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(folder, 'own.ts'), 'export const own = 1;\n');
  writeFileSync(join(folder, 'fixture', 'inner.ts'), 'export const inner = 1;\n');
  writeFileSync(
    join(folder, 'fixture', 'node_modules', 'dep', 'basic.test.cjs'),
    "require('node:test');\n",
  );
  const names = sourceFiles(folder).map((file) => relative(folder, file).split(sep).join('/'));
  assert.deepEqual(names.sort(), ['fixture/inner.ts', 'own.ts']);
});
