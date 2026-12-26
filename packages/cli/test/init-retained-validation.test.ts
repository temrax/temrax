import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';
import { run } from '../src/cli.ts';
import { processHost } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';

const config = 'temrax.config.json';
const explicit = ['--test-command', 'npm test', '--test-reports', 'results/*.xml'];
const node = { 'package.json': '{"scripts":{"test":"node --test"}}', 'sum.test.js': '' };
const python = { 'pytest.ini': '[pytest]\n', 'test_sum.py': 'def test_sum(): pass\n' };

function settings(schemaVersion: number, evidence: object = {}) {
  return JSON.stringify({
    schemaVersion,
    operation: { mode: 'single-user' },
    evidence: { verify: { effectLevel: 'required' }, ...evidence },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  });
}

function project(t: TestContext, files: Record<string, string> = node) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-retained-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = t.mock.method(childProcess, 'execFileSync', () => {
    throw new Error('Outside Git');
  });
  syncBuiltinESMExports();
  t.after(() => {
    git.mock.restore();
    syncBuiltinESMExports();
  });
  function put(name: string, text: string) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const [name, text] of Object.entries(files)) put(name, text);
  const read = () => readFileSync(join(root, config), 'utf8');
  async function init(...options: string[]) {
    const lines: string[] = [];
    const shown: string[] = [];
    const exit = await run(['init', '--repository', root, ...options], {
      ...processHost(),
      home: root,
      environment: {},
      write: (line) => lines.push(line),
      terminal: () => ({ show: (text) => shown.push(text), ask: async () => '' }),
    });
    assert.equal(lines.length, 1);
    return { exit, answer: JSON.parse(lines[0]!), shown: shown.join('\n') };
  }
  async function refuses(text: string, reason: RegExp, ...options: string[]) {
    put(config, text);
    const before = readdirSync(root, { recursive: true });
    const { exit, answer, shown } = await init(...options);
    assert.equal(read(), text);
    assert.equal(exit, EXIT.refused, JSON.stringify(answer));
    assert.equal(answer.refusal, 'init_conflict');
    assert.match(answer.message, /temrax\.config\.json/u);
    assert.match(answer.message, reason);
    assert.doesNotMatch(answer.message + shown, /Already set up|delete the file/u);
    assert.deepEqual(readdirSync(root, { recursive: true }), before);
  }
  return { init, put, read, refuses };
}

for (const [action, options] of [
  ['keep', []],
  ['replace', explicit],
] as const) {
  test('init cannot ' + action + ' a default with duplicate sections', async (t) => {
    const p = project(t);
    const original = settings(7);
    const duplicate = original.replace('"evidence":', '"evidence":{},"evidence":');
    await p.refuses(duplicate, /duplicate/u, ...options);
    p.put(config, original);
    assert.equal((await p.init(...options)).exit, EXIT.passed);
    if (action === 'keep') assert.equal(p.read(), original);
    else assert.equal(JSON.parse(p.read()).evidence.stack.adapter, 'command');
  });
}

test('escaped duplicate keys inside an otherwise matching explicit setup refuse', async (t) => {
  const p = project(t);
  assert.equal((await p.init(...explicit)).exit, EXIT.passed);
  const original = p.read();
  const duplicate = original.replace('"adapter":', '"\\u0061dapter":"node","adapter":');
  assert.notEqual(duplicate, original);
  await p.refuses(duplicate, /duplicate/u, ...explicit);
  p.put(config, original);
  assert.deepEqual((await p.init(...explicit)).answer.changed, []);
  assert.equal(p.read(), original);
});

for (const [reason, files, version, stack, extra] of [
  ['commands_unsupported', node, 10, { adapter: 'node' }, { environment: ['CI'] }],
  ['checks_unsupported', python, 9, { adapter: 'python' }, { checks: ['lint'] }],
] as const) {
  test('saved settings refuse ' + reason + ' and keep the supported adapter', async (t) => {
    const p = project(t, files);
    await p.refuses(settings(version, { stack: { ...stack, ...extra } }), new RegExp(reason, 'u'));
    const valid = settings(version, { stack });
    p.put(config, valid);
    assert.equal((await p.init()).exit, EXIT.passed);
    assert.equal(p.read(), valid);
  });
}

test('the store must be local even for retained commands', async (t) => {
  const p = project(t);
  await p.refuses(settings(9, { store: { destination: 'ci-artifact' } }), /store_unsupported/u);
  p.put(config, settings(7));
  assert.equal((await p.init(...explicit)).exit, EXIT.passed);
  const { stack } = JSON.parse(p.read()).evidence;
  await p.refuses(
    settings(10, { stack, store: { destination: 'ci-artifact' } }),
    /store_unsupported/u,
  );
  const valid = settings(10, {
    stack: { ...stack, environment: ['CI'] },
    store: { destination: 'local' },
  });
  p.put(config, valid);
  assert.equal((await p.init()).exit, EXIT.passed);
  assert.equal(p.read(), valid);
});

test('required lint needs a tool in the lockfile and reports a missing installation', async (t) => {
  const p = project(t);
  const text = settings(9, { stack: { adapter: 'node', checks: ['lint'] } });
  await p.refuses(text, /lint.*eslint.*declare.*package\.json.*pnpm-lock\.yaml/iu);
  p.put('pnpm-lock.yaml', lockfileOf({}));
  await p.refuses(text, /lint_tool_unavailable/u);
  const eslint = {
    'node_modules/eslint/package.json': JSON.stringify({
      name: 'eslint',
      version: '1.0.0',
      bin: { eslint: 'bin/eslint.js' },
    }),
    'node_modules/eslint/bin/eslint.js': '',
  };
  const lock = lockfileOf(eslint);
  p.put('pnpm-lock.yaml', lock);
  const missing = await p.init();
  assert.equal(missing.exit, EXIT.passed);
  assert.match(missing.answer.hint, /eslint.*not installed/u);
  const again = await p.init();
  assert.equal(again.answer.hint, missing.answer.hint);
  assert.match(again.shown, /eslint.*not installed/u);
  assert.doesNotMatch(again.answer.message + again.shown, /Already set up|Setup wrote/u);
  for (const [name, contents] of Object.entries(eslint)) p.put(name, contents);
  p.put('node_modules/.pnpm/lock.yaml', lock);
  const ready = await p.init();
  assert.equal(ready.exit, EXIT.passed);
  assert.equal(ready.answer.hint, undefined);
  assert.equal(ready.answer.message, 'Already set up.');
  assert.equal(p.read(), text);
});
