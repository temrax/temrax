import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';
import { inspectScriptLink, isOwnLauncherCommand } from '../src/presets/javascript-scripts.ts';

function plan(scripts: Record<string, string>) {
  const files = new Map([
    ['package.json', JSON.stringify({ name: 'sample', scripts })],
    ['pnpm-lock.yaml', ''],
    ['tools/make.js', ''],
    ['tests/unit.test.js', ''],
    ['tests/browser.test.js', ''],
    ['tests/typed.test.ts', ''],
  ]);
  return commands({ paths: [...files.keys()].sort(), read: (file) => files.get(file) ?? null });
}

const build = 'node tools/make.js build --test --preview';

test('a build script with its own --test option leaves the unit suite usable', () => {
  const result = plan({
    'test:unit': 'node --test tests/unit.test.js',
    'build:test': build,
    'test:browser': 'pnpm build:test && node --test tests/browser.test.js',
  });
  if (typeof result === 'string') assert.fail(result);
  assert.equal(result.commands.length, 1);
  assert.ok(result.commands[0]?.args?.includes('tests/unit.test.js'));
  assert.ok(result.notRun?.some((item) => item.reason.includes('test:browser')));
});

test('a script argument cannot turn a launcher into the Node runner', () => {
  for (const command of [
    build,
    'c8 ' + build,
    'node -- tools/make.js --test',
    'node - --test',
    'node --import tsx tools/make.js --test-reporter spec --test',
  ]) {
    assert.notEqual(inspectScriptLink(command).kind, 'runner', command);
  }
  assert.equal(isOwnLauncherCommand(build, 'test', {}), true);
});

test('Node options with values before --test keep the runner and its test paths', () => {
  const result = plan({ test: 'node --import tsx --test tests/*.test.ts' });
  if (typeof result === 'string') assert.fail(result);
  assert.equal(result.commands[0]?.tool, 'node');
  assert.deepEqual(result.commands[0]?.args?.slice(-4), [
    '--import',
    'tsx',
    '--test',
    'tests/*.test.ts',
  ]);
  assert.match(String(plan({ test: 'node --test build/*.test.js' })), /run compiled files/u);
});

test('a loader or test option value is not a script name', () => {
  for (const prefix of [
    '--experimental-loader ./tools/hooks.js',
    '--test-coverage-include src/*.js',
    '--test-name-pattern smoke',
    '--test-reporter spec',
    '--require ./tools/hooks.js',
    '--import=tsx',
  ]) {
    const parsed = inspectScriptLink('node ' + prefix + ' --test');
    assert.equal(parsed.kind, 'runner', prefix);
  }
});
