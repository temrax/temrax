import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/go.ts';
import { commitAll, makeRepository, type Files } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const setup = (...paths: string[]) =>
  commands({ paths: paths.sort(), read: () => assert.fail('unexpected read') });
const testArgs = ['test', '-json', '-count=1', '-run=.', '-skip=', '-short=false', './...'];

test('a root module and its nested module each run all their own tests once', () => {
  const answer = setup(
    'go.mod',
    'pkg/order_test.go',
    'pkg/total_test.go',
    'tools/go.mod',
    'tools/cli/main_test.go',
  );
  if (typeof answer === 'string') assert.fail(answer);
  assert.deepEqual(answer.commands, [
    { name: 'go-1', tool: 'go', args: testArgs, format: 'go-json', reports: 'stdout' },
    {
      name: 'go-2',
      tool: 'go',
      args: ['-C', 'tools', ...testArgs],
      format: 'go-json',
      reports: 'stdout',
    },
  ]);
  assert.deepEqual(answer.environment, [
    'GOPATH',
    'GOMODCACHE',
    'GOCACHE',
    'GOPRIVATE',
    'XDG_CACHE_HOME',
    'APPDATA',
  ]);
});

test('Go ignores dependency modules, test data and files excluded from package discovery', () => {
  const paths = ['vendor', 'testdata', '.cache', '_tools', 'node_modules'].flatMap((dir) => [
    dir + '/go.mod',
    dir + '/demo_test.go',
  ]);
  assert.deepEqual(setup('go.work', ...paths), { commands: [], environment: [] });
  assert.deepEqual(setup('go.sum', 'order_test.go'), { commands: [], environment: [] });
  assert.deepEqual(setup('go.mod', '_draft_test.go', '.copy_test.go', 'order.go', ...paths), {
    commands: [],
    environment: [],
    withoutTests: ['.'],
  });
  assert.match(String(setup('go.work', '{reports}/go.mod', '{reports}/a_test.go')), /folder/u);
});

async function initialize(t: TestContext, files: Files) {
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, files);
  writeFileSync(join(repository, 'untracked_test.go'), 'package demo');
  const exit = await run(['init', '--repository', repository], host);
  assert.equal(exit, EXIT.passed, lines.at(-1));
  return {
    answer: JSON.parse(lines.at(-1)!),
    settings: JSON.parse(readFileSync(join(repository, 'temrax.config.json'), 'utf8')),
  };
}

test('a Maven test cannot stand in for a Go module that setup cannot run', async (t) => {
  const mixed = (folder: string) => ({
    'app/pom.xml': '<project/>',
    'app/src/test/java/OrderTest.java': 'class OrderTest {}',
    'go.work': 'go 1.24\nuse ./' + folder + '\n',
    [folder + '/go.mod']: 'module example.com/orders',
    [folder + '/order_test.go']: 'package orders',
    [folder + '/tax_test.go']: 'package orders',
  });
  const { root, host, lines } = makeHost(t);
  const repository = makeRepository(root, mixed('{reports}'));
  assert.equal(await run(['init', '--repository', repository], host), EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.ok(answer.message.includes('{reports}'));
  assert.match(answer.message, /--test-command.*--test-format go-json.*--test-reports stdout/u);
  assert.ok(!existsSync(join(repository, 'temrax.config.json')));
  const { settings } = await initialize(t, mixed('orders'));
  assert.deepEqual(
    settings.evidence.stack.commands.map(({ tool }: { tool: string }) => tool).sort(),
    ['go', 'mvn'],
  );
});

test('init adds the workspace folder once and keeps each module path as one argument', async (t) => {
  const { settings } = await initialize(t, {
    'server/go.work': 'go 1.24\nuse (\n "./Order API"\n ./tax\n)\n',
    'server/Order API/go.mod': 'module example.com/orders',
    'server/Order API/order_test.go': 'package orders',
    'server/tax/go.mod': 'module example.com/tax',
    'server/tax/rate_test.go': 'package tax',
  });
  assert.deepEqual(
    settings.evidence.stack.commands,
    ['Order API', 'tax'].map((folder, index) => ({
      name: 'go-' + (index + 1),
      cwd: 'server',
      tool: 'go',
      args: ['-C', folder, ...testArgs],
      format: 'go-json',
      reports: 'stdout',
    })),
  );
});

test('init names untested modules while configuring the tested ones', async (t) => {
  const { answer, settings } = await initialize(t, {
    'server/go.mod': 'module example.com/server',
    'server/lib/go.mod': 'module example.com/lib',
    'server/api/go.mod': 'module example.com/api',
    'server/api/api_test.go': 'package api',
  });
  assert.deepEqual(answer.notCovered, [
    { technology: 'Go', folder: 'server' },
    { technology: 'Go', folder: 'server/lib' },
  ]);
  assert.equal(settings.evidence.stack.commands.length, 1);
  assert.deepEqual(settings.evidence.stack.commands[0].args, ['-C', 'api', ...testArgs]);
  assert.equal(settings.evidence.stack.withoutTests, undefined);
});

test('an empty Go module leaves the Node adapter in place and is still named', async (t) => {
  const { answer, settings } = await initialize(t, {
    'package.json': '{}',
    'go.mod': 'module demo',
  });
  assert.equal(settings.schemaVersion, 7);
  assert.deepEqual(answer.notCovered, [{ technology: 'Go', folder: '.' }]);
});

test('an existing adapter names the whole Go project once, even with testless modules', async (t) => {
  for (const marker of ['package.json', 'pyproject.toml']) {
    const { root, host, lines } = makeHost(t);
    const folder = makeRepository(root, { [marker]: marker === 'package.json' ? '{}' : '' });
    const init = () => run(['init', '--repository', folder], host);
    assert.equal(await init(), EXIT.passed);
    const before = readFileSync(join(folder, 'temrax.config.json'), 'utf8');
    commitAll(folder, {
      'go.mod': 'module example.com/app',
      'lib/go.mod': 'module example.com/lib',
      'api/go.mod': 'module example.com/api',
      'api/api_test.go': 'package api',
    });
    assert.equal(await init(), EXIT.passed);
    assert.equal(readFileSync(join(folder, 'temrax.config.json'), 'utf8'), before);
    assert.deepEqual(JSON.parse(lines.at(-1)!).notCovered, [{ technology: 'Go', folder: '.' }]);
  }
});

test('a Go file, go.sum or vendored module leaves a Node project alone', async (t) => {
  const { settings } = await initialize(t, {
    'package.json': '{}',
    'go.sum': '',
    'vendor/demo/go.mod': 'module demo',
    'vendor/demo/demo_test.go': 'package demo',
    'main.go': 'package main',
  });
  assert.equal(settings.schemaVersion, 7);
  assert.equal(settings.evidence.stack, undefined);
});
