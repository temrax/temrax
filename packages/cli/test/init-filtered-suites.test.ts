import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from './support/init-project.ts';
import { commitAll } from './support/test-command.ts';

test('init reports the ignored entry and keeps the project scripts', async (t) => {
  const tax = JSON.stringify({
    name: 'tax',
    main: 'dist/index.js',
    scripts: { build: 'node build.cjs' },
  });
  const p = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0', tax: '*' },
    }),
    'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'packages/tax/package.json': tax,
    'packages/tax/build.cjs': "require('node:fs').mkdirSync('dist');",
    'packages/tax/.gitignore': '/dist/\n',
    'cart.test.ts': "import 'tax';",
  });
  const { exit, answer } = await p.init('--json');
  assert.equal(exit, 0, JSON.stringify(answer));
  const notes = (answer.notes ?? []).join('\n');
  assert.match(
    notes,
    /"tax".*packages\/tax\/dist\/index\.js.*Git ignores.*evidence\.stack\.commands/u,
  );
  assert.doesNotMatch(notes, /npm run build/u);
  assert.equal(existsSync(join(p.folder, 'packages/tax/dist')), false);
  assert.equal(readFileSync(join(p.folder, 'packages/tax/package.json'), 'utf8'), tax);
  assert.equal(p.commands().length, 1);
});

test('a workspace build note preserves fresh Node defaults and saved review rules', async (t) => {
  const files = {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'node --test' },
    }),
    'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'packages/tax/package.json': JSON.stringify({
      name: '@shop/tax',
      main: 'dist/index.js',
      scripts: { build: 'tsc' },
    }),
    'cart.test.js': "require('@shop/tax');",
  };
  const plain = project(t, files);
  const p = project(t, { ...files, '.gitignore': 'dist/\n' });
  const config = 'temrax.config.json';
  const read = () => readFileSync(join(p.folder, config), 'utf8');
  assert.equal((await plain.init('--json')).exit, 0);
  const fresh = await p.init('--json');
  assert.equal(fresh.exit, 0, JSON.stringify(fresh.answer));
  assert.equal(read(), readFileSync(join(plain.folder, config), 'utf8'));
  assert.equal(p.commands().length, 0);
  const settings = JSON.parse(read());
  settings.schemaVersion = 9;
  settings.evidence.stack = { adapter: 'node' };
  settings.review = { required: [{ role: 'code-review', paths: 'repository' }] };
  const saved = JSON.stringify(settings, null, 2) + '\n';
  commitAll(p.folder, { [config]: saved });
  const again = await p.init('--json');
  assert.equal(again.exit, 0, JSON.stringify(again.answer));
  assert.equal(read(), saved);
  for (const { answer } of [fresh, again]) {
    const notes = (answer.notes ?? []).join('\n');
    assert.match(notes, /"@shop\/tax".*Git ignores.*evidence\.stack\.commands/u);
    assert.match(notes, /Keep a plain node --test script intact/u);
    assert.doesNotMatch(notes, /npm run build|&& node --test/u);
  }
});

for (const filtered of [true, false]) {
  test(
    'a Playwright alias covers the root only without filters, filtered=' + filtered,
    async (t) => {
      // Solo Playwright tests whether an unfiltered alias replaces the root config run.
      const p = project(t, {
        'package.json': JSON.stringify({
          scripts: {
            e2e: 'playwright test' + (filtered ? ' --grep smoke' : ''),
          },
          devDependencies: { '@playwright/test': '1.61.1' },
        }),
        'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
        'playwright.config.ts':
          "export default {testDir:'./browser',webServer:{command:'npm run dev',port:3000}};\n",
        'browser/smoke.spec.ts':
          "import {test} from '@playwright/test';test('smoke',async()=>{});\n",
        'browser/pay.spec.ts': "import {test} from '@playwright/test';test('pay',async()=>{});\n",
      });
      const { exit, answer } = await p.init();
      assert.equal(exit, 0, JSON.stringify(answer));
      const cmds = p.commands();
      const direct = cmds.filter(
        (c) =>
          c.args?.includes('playwright') && c.args?.includes('test') && !c.args?.includes('--grep'),
      );
      assert.equal(direct.length, filtered ? 1 : 0, JSON.stringify(cmds));
      assert.ok(
        cmds.some((c) => c.args?.includes('e2e')),
        JSON.stringify(cmds),
      );
    },
  );
  test(
    'a filtered Jest workspace script cannot replace its whole project, filtered=' + filtered,
    async (t) => {
      const p = project(t, {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { jest: '29.7.0' },
        }),
        'yarn.lock': '# yarn lockfile v1\n',
        'packages/a/package.json': JSON.stringify({
          name: 'a',
          scripts: { test: filtered ? 'jest --testNamePattern=smoke' : 'jest' },
        }),
        'packages/a/jest.config.js': 'module.exports={};\n',
        'packages/a/pay.test.js': "test('pay',()=>{});\n",
        'packages/a/smoke.test.js': "test('smoke',()=>{});\n",
      });
      const { exit, answer } = await p.init();
      assert.equal(exit, 0, JSON.stringify(answer));
      const cmds = p.commands();
      assert.equal(
        cmds.filter((c) => c.args?.includes('--projects') && c.args?.includes('packages/a')).length,
        filtered ? 1 : 0,
        JSON.stringify(cmds),
      );
      assert.ok(
        cmds.some((c) => c.args?.includes('workspace') && c.args?.includes('a')),
        JSON.stringify(cmds),
      );
    },
  );
}

test('a missing required check never suggests deleting review settings before adding Go', async (t) => {
  const p = project(t, {
    'package.json': '{"scripts":{"test":"node --test"}}',
    'cart.test.js': 'require("node:test")("cart",()=>{});\n',
  });
  assert.equal((await p.init()).exit, 0);
  const file = 'temrax.config.json';
  const read = () => readFileSync(join(p.folder, file), 'utf8');
  const config = JSON.parse(read());
  config.schemaVersion = 9;
  config.review = { required: [{ role: 'code-review', paths: 'repository' }] };
  config.evidence.stack = { adapter: 'node', checks: ['typecheck'] };
  const text = JSON.stringify(config, null, 2) + '\n';
  commitAll(p.folder, {
    [file]: text,
    'go.mod': 'module example.com/shop\n',
    'cart_test.go': 'package shop\nfunc TestCart(t *testing.T) {}\n',
  });
  const blocked = await p.init();
  assert.equal(blocked.exit, 3, JSON.stringify(blocked.answer));
  assert.match(blocked.answer.message, /typecheck_missing/u);
  assert.doesNotMatch(blocked.answer.message, /delete|remove .*config/iu);
  assert.equal(read(), text);
  delete config.evidence.stack.checks;
  const saved = JSON.stringify(config, null, 2) + '\n';
  commitAll(p.folder, { [file]: saved });
  const updated = await p.init();
  assert.equal(updated.exit, 0, JSON.stringify(updated.answer));
  assert.match(updated.answer.message, /schemaVersion.*10/u);
  assert.match(updated.answer.message, /adapter.*command/u);
  assert.equal(read(), saved);
});
