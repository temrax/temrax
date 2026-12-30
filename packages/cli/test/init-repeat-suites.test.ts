import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig, reviewSettings } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { gitPath, makeHost } from './support/world.ts';
import { applyTemplate } from '../src/agents/template.ts';
import { editJson } from '../src/agents/json-edit.ts';
import { checkProblem } from '../src/suite-problem.ts';
import { previousProcedures } from '../src/procedure.ts';
import { commitAll } from './support/test-command.ts';
import { project } from './support/init-project.ts';

const configuration = 'temrax.config.json';
const defaults = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};
const jestProject = {
  'package.json': JSON.stringify({
    scripts: { test: 'jest' },
    devDependencies: { jest: '29.7.0' },
  }),
  'cart.test.js': 'test("cart", () => expect(2).toBe(2));\n',
};
const read = (folder: string) => readFileSync(join(folder, configuration), 'utf8');
const oldInstructions =
  '<!-- temrax:start -->\n\n' + previousProcedures[4] + '\n\n<!-- temrax:end -->\n';

test('renewing the 1.0.0 procedure migrates untouched Jest defaults to the fresh command', async (t) => {
  const p = project(t, {
    ...jestProject,
    'AGENTS.md': oldInstructions,
    [configuration]: JSON.stringify(defaults, null, 2) + '\n',
  });
  const result = await p.init();
  assert.equal(result.exit, 0, JSON.stringify(result.answer));
  assert.equal(result.answer.stack, 'command');
  assert.ok(result.answer.changed.includes(configuration));
  assert.ok(result.answer.changed.includes('AGENTS.md'));
  assert.equal(JSON.parse(read(p.folder)).schemaVersion, 10);
  assert.equal(p.commands()[0]?.format, 'jest-json');
  const fresh = project(t, jestProject);
  assert.equal((await fresh.init()).exit, 0);
  assert.deepEqual(p.commands(), fresh.commands());
  assert.deepEqual((await p.init()).answer.changed, []);
  const { host, lines } = makeHost(t);
  const base = commitAll(p.folder, {});
  commitAll(p.folder, { 'cart.test.js': 'test("cart", () => expect(1 + 1).toBe(2));\n' });
  const exit = await run(
    ['verify', 'plan', '--repository', p.folder, '--base', base, '--git', gitPath()],
    host,
  );
  const resultLine = JSON.parse(lines.at(-1)!);
  assert.equal(exit, 0, JSON.stringify(resultLine));
  assert.equal(resultLine.outcome, 'planned');
  assert.match(lines.at(-1)!, /jest/u);
});

test('renewal keeps an edited Jest configuration and points to the unmatched command', async (t) => {
  const custom =
    JSON.stringify(
      applyTemplate(JSON.parse(JSON.stringify(defaults)), { setup: 'review', writers: ['claude'] }),
      null,
      2,
    ) + '\n';
  const p = project(t, { ...jestProject, 'AGENTS.md': oldInstructions, [configuration]: custom });
  const result = await p.init();
  assert.equal(result.exit, 0, JSON.stringify(result.answer));
  assert.equal(read(p.folder), custom);
  assert.ok(!result.answer.changed.includes(configuration));
  assert.match(result.answer.message, /jest.*evidence.stack/iu);
});

const nodeFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.js"' } }),
  'test/math.test.js': 'require("node:test")("addition",()=>{});\n',
};
const browser = {
  'package.json': JSON.stringify({
    scripts: { test: 'jest', 'test:browser': 'playwright test' },
    devDependencies: { jest: '29.7.0', '@playwright/test': '1.61.1' },
    jest: { testMatch: ['**/*.test.js'] },
  }),
  'playwright.config.ts':
    'export default {testDir:"./e2e",webServer:{command:"npm run dev",port:3000}};\n',
  'e2e/cart.spec.ts': 'import {test} from "@playwright/test"; test("cart",async()=>{});\n',
};
const integration = {
  'package.json': JSON.stringify({
    scripts: {
      test: 'node --test "test/*.test.js"',
      'test:integration': 'mocha "integration/*.test.js"',
    },
    devDependencies: { mocha: '11.0.0' },
  }),
  'integration/session.test.js': 'it("session",()=>{});\n',
};
for (const [name, before, extra] of [
  ['playwright', jestProject, browser],
  ['mocha', nodeFiles, integration],
] as const) {
  test(
    'repeat setup names the missing ' + name + ' suite without replacing existing tests',
    async (t) => {
      const p = project(t, before);
      assert.equal((await p.init()).exit, 0);
      const text = read(p.folder);
      p.shown();
      commitAll(p.folder, extra);
      const result = await p.init();
      const fresh = project(t, { ...before, ...extra });
      const first = await fresh.init();
      assert.equal(first.exit, 0, JSON.stringify(first.answer));
      assert.equal(result.exit, 0);
      assert.equal(read(p.folder), text);
      assert.deepEqual(result.answer.changed, []);
      if (name === 'playwright') {
        // Browser suites beside unit tests are not auto-configured on fresh setup; repeat setup
        // keeps existing tests intact and lists Playwright under notRun with its finished JSON entry.
        assert.equal(result.answer.message, 'Already set up.');
        assert.ok(
          result.answer.notRun?.some(
            (entry: { reason: string }) =>
              /playwright/iu.test(entry.reason) && entry.reason.includes('evidence.stack.commands'),
          ),
          JSON.stringify(result.answer.notRun),
        );
        assert.match(p.shown(), /playwright.*evidence\.stack\.commands/iu);
      } else {
        assert.match(result.answer.message, new RegExp(name, 'iu'));
        assert.match(p.shown(), new RegExp(name + '.*evidence.stack', 'iu'));
        assert.doesNotMatch(result.answer.message, /Already set up/u);
        assert.doesNotMatch(result.answer.message, /\bnode\b/iu);
      }
      assert.equal((await fresh.init()).answer.message, 'Already set up.');
    },
  );
}

test('enabling required reviews on a generated setup keeps both reviews and test settings', async (t) => {
  for (const files of [nodeFiles, jestProject]) {
    const p = project(t, files);
    assert.equal((await p.init()).exit, 0);
    const initial = read(p.folder);
    const updated = applyTemplate(JSON.parse(initial), { setup: 'review', writers: ['claude'] });
    const text = editJson(initial, { ...updated });
    const config = resolveConfig({ project: text });
    assert.ok(reviewSettings(config).required.length);
    assert.ok(updated.review?.required?.length);
    commitAll(p.folder, { [configuration]: text });
    p.shown();
    const again = await p.init();
    assert.equal(again.exit, 0, JSON.stringify(again.answer));
    assert.deepEqual(again.answer.changed, []);
    assert.equal(again.answer.message, 'Already set up.');
    assert.doesNotMatch(p.shown(), /delete temrax\.config\.json/u);
    assert.equal(read(p.folder), text);
  }
});

test('setup explains why a competing pnpm lock blocks a retained Node type check', async (t) => {
  const integrity = 'sha512-' + Buffer.alloc(64).toString('base64');
  const devDependencies = { typescript: '5.7.3' };
  const p = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' }, devDependencies }),
    'cart.test.js': 'require("node:test")("cart",()=>{});\n',
    'tsconfig.json': '{"compilerOptions":{"noEmit":true}}\n',
    'package-lock.json': JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { devDependencies },
        'node_modules/typescript': {
          version: '5.7.3',
          integrity,
          resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.7.3.tgz',
          bin: { tsc: 'bin/tsc' },
        },
      },
    }),
  });
  assert.equal((await p.init()).answer.stack, 'node');
  const original = read(p.folder);
  assert.equal(checkProblem(p.folder, []), null);
  p.shown();
  commitAll(p.folder, {
    'pnpm-lock.yaml':
      "lockfileVersion: '9.0'\n\nimporters:\n  .:\n    devDependencies:\n      typescript:\n        specifier: 5.7.3\n        version: 5.7.3\n\npackages:\n  typescript@5.7.3:\n    resolution: {integrity: " +
      integrity +
      '}\n',
  });
  assert.equal(checkProblem(p.folder, [])?.checks.reason, 'launcher_unknown');
  const again = await p.init();
  assert.equal(again.exit, 0);
  assert.equal(read(p.folder), original);
  assert.match(again.answer.hint, /package-lock\.json.*pnpm-lock\.yaml.*remove/iu);
  const shown = p.shown();
  assert.doesNotMatch(shown, /lockfile ignored|ignored.*lockfile/iu);
  assert.doesNotMatch(JSON.stringify(again.answer), /ignored.*lockfile|lockfile ignored/iu);
  assert.match(shown, /package-lock\.json.*pnpm-lock\.yaml.*remove/iu);
});

test('a retained version 9 Node adapter names the Go suite after a package manager change', async (t) => {
  const p = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'order.test.js': 'require("node:test")("order",()=>{});\n',
  });
  assert.equal((await p.init()).answer.stack, 'node');
  const settings = JSON.parse(read(p.folder));
  settings.schemaVersion = 9;
  const text = JSON.stringify(settings, null, 2) + '\n';
  commitAll(p.folder, {
    [configuration]: text,
    'package.json': JSON.stringify({
      packageManager: 'pnpm@10.10.0',
      scripts: { test: 'node --test' },
    }),
    'go.mod': 'module example.com/service\ngo 1.22\n',
    'order_test.go': 'package service\nimport "testing"\nfunc TestOrder(t *testing.T) {}\n',
  });
  p.shown();
  const result = await p.init();
  assert.equal(result.exit, 0);
  assert.equal(result.answer.stack, 'node');
  assert.equal(read(p.folder), text);
  assert.deepEqual(result.answer.changed, []);
  assert.match(result.answer.message, /go.*evidence.stack/iu);
  assert.match(result.answer.hint, /go/iu);
  assert.doesNotMatch(result.answer.message, /Already set up/u);
  assert.match(p.shown(), /go.*evidence.stack/iu);
});

test('retained PHP commands still report newly excluded tests on ordinary and JSON setup', async (t) => {
  const p = project(t, {
    'composer.json': JSON.stringify({ 'require-dev': { 'phpunit/phpunit': '11.0.0' } }),
    'tests/TaxTest.php': '<?php class TaxTest {}',
  });
  assert.equal((await p.init()).exit, 0);
  const saved = read(p.folder);
  commitAll(p.folder, { 'src/OrderTest.php': '<?php class OrderTest {}' });
  p.shown();
  for (const flags of [[], ['--json']]) {
    const result = await p.init(...flags);
    assert.equal(result.exit, 0);
    assert.match(JSON.stringify(result.answer), /src\/OrderTest.php/u);
    if (!flags.length) assert.match(p.shown(), /src\/OrderTest.php/u);
    else assert.equal(p.shown(), '');
    assert.equal(read(p.folder), saved);
  }
});

test('init refuses a Node manifest with a leading UTF-8 mark before writing', async (t) => {
  const text = JSON.stringify({ scripts: { test: 'node --test' } });
  for (const prefix of ['', '\uFEFF', '\uFEFF\uFEFF']) {
    const p = project(t, {
      'package.json': prefix + text,
      'sum.test.js': "require('node:test')('sum',()=>{})",
    });
    const result = await p.init('--json');
    if (!prefix) {
      assert.equal(result.exit, 0);
      assert.equal(result.answer.stack, 'node');
      continue;
    }
    assert.equal(result.exit, 3);
    assert.match(result.answer.message, /package\.json.*UTF-8.*BOM/u);
    for (const name of [configuration, 'AGENTS.md', 'CLAUDE.md'])
      assert.equal(existsSync(join(p.folder, name)), false);
    assert.equal(readFileSync(join(p.folder, 'package.json'), 'utf8'), prefix + text);
  }
});

test('a refused setup lists competing lockfile paths in JSON', async (t) => {
  const p = project(t, {
    'package.json': '{}',
    'test.mts': '',
    'package-lock.json': '{}',
    'pnpm-lock.yaml': '',
    'yarn.lock': '',
  });
  const plain = await p.init();
  assert.equal(plain.exit, 3);
  assert.match(plain.answer.message, /competing lockfiles.*--json/iu);
  const full = await p.init('--json');
  assert.equal(full.exit, 3);
  assert.equal(full.answer.refusal, plain.answer.refusal);
  assert.doesNotMatch(full.answer.message, /temrax init --json/u);
  assert.deepEqual(full.answer.notRun?.map(({ file }: { file: string }) => file).sort(), [
    'pnpm-lock.yaml',
    'test.mts',
    'yarn.lock',
  ]);
  assert.equal(existsSync(join(p.folder, configuration)), false);
});
