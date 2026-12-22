// The fixed argument form of the installed stack adapter program: the adapter and, for `node`, the
// check kinds the trusted configuration requires (claim 11, REQ-STACK-005). Anything outside the
// form starts no adapter.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checksArgument, commandsArgument, readAdapterArguments } from '../src/stacks.ts';

test('the argument naming required kinds is sorted and names each kind once', () => {
  assert.equal(checksArgument([]), null);
  assert.equal(checksArgument(['typecheck', 'build']), '--checks=build,typecheck');
  assert.equal(
    checksArgument(['lint', 'format', 'typecheck', 'build']),
    '--checks=build,format,lint,typecheck',
  );
  assert.throws(() => checksArgument(['lint', 'lint']));
  assert.throws(() => checksArgument(['test' as never]));
});

test('only the fixed argument form starts an adapter', () => {
  assert.deepEqual(readAdapterArguments(['node']), { adapter: 'node', checks: [] });
  assert.deepEqual(readAdapterArguments(['python']), { adapter: 'python', checks: [] });
  assert.deepEqual(readAdapterArguments(['node', '--checks=build,lint']), {
    adapter: 'node',
    checks: ['build', 'lint'],
  });
  const refused: string[][] = [
    [],
    ['ruby'],
    ['node', ''],
    ['node', '--checks='],
    ['node', '--checks=lint,build'],
    ['node', '--checks=lint,lint'],
    ['node', '--checks=build,,lint'],
    ['node', '--checks=test'],
    ['node', '--checks=Build'],
    ['node', '--checks', 'build'],
    ['node', '--checks=build', '--checks=lint'],
    ['node', '--checks=build '],
    ['node', '--Checks=build'],
    ['node', 'build'],
    ['python', '--checks=format'],
    ['--checks=build', 'node'],
  ];
  for (const args of refused) assert.equal(readAdapterArguments(args), null, args.join(' '));
});

test('the argument naming test commands is read exactly as it is written', () => {
  const commands = [
    { name: 'api', format: 'junit-xml' },
    { name: 'web-app', format: 'junit-xml' },
  ];
  const argument = '--commands=api:junit-xml,web-app:junit-xml';
  assert.equal(commandsArgument(commands), argument);
  assert.deepEqual(readAdapterArguments(['command', argument]), {
    adapter: 'command',
    checks: [],
    commands,
  });
  const refused: string[][] = [
    ['command'],
    ['command', '--commands='],
    ['command', '--commands=api'],
    ['command', '--commands=api:other'],
    ['command', '--commands=api:junit-xml,'],
    ['command', '--commands=api:junit-xml,api:junit-xml'],
    ['command', '--commands=../api:junit-xml'],
    ['command', '--checks=build'],
    ['command', argument, '--checks=build'],
    ['node', argument],
  ];
  for (const args of refused) assert.equal(readAdapterArguments(args), null, args.join(' '));
  assert.throws(() => commandsArgument([]));
});
