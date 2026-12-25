// Verification diagnosis reported by `temrax init` before the first run.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { NODE, project, PYTHON } from './support/init-commands.ts';
import type { Files } from './support/test-command.ts';

test('setup names what keeps the project from being verified and still sets it up', async (t) => {
  const locked = {
    version: '4.1.10',
    resolved: 'https://registry.npmjs.org/vitest/-/tool-4.1.10.tgz',
    integrity: `sha512-${Buffer.alloc(64, 17).toString('base64')}`,
    bin: { vitest: 'vitest.mjs' },
  };
  const manifest = { scripts: { test: 'vitest run' }, devDependencies: { vitest: '4.1.10' } };
  const packages = { '': manifest, 'node_modules/vitest': locked };
  const typed = { scripts: { test: 'node --test' }, devDependencies: { typescript: '6.0.2' } };
  const compiler = {
    ...{ ...locked, version: '6.0.2', bin: { tsc: 'bin/tsc' } },
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-6.0.2.tgz',
  };
  const script = (test: string) => ({ 'package.json': JSON.stringify({ scripts: { test } }) });
  const make = (tool: string) => ['--test-command', tool, '--test-reports', 'out/*.xml'];
  // Version 1.0.0 set up a project with Vitest like one with Node's own runner. It stays as it is.
  const before = project(t, NODE);
  await before.init();
  const rows: [string, Files, string[], string | undefined][] = [
    ['a readable script with a test', NODE, [], undefined],
    [
      'the script that npm init writes',
      script('echo "Error: no test specified" && exit 1'),
      [],
      cures.scriptUnread,
    ],
    ['no test file', script('node --test'), [], cures.noNodeTest],
    [
      'a test tool that is not installed',
      {
        'temrax.config.json': before.read(),
        'package.json': JSON.stringify(manifest),
        'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }),
        'src/sum.test.js': '',
      },
      [],
      cures.notInstalled(['vitest']),
    ],
    [
      'a test tool without a lockfile that nobody installed',
      {
        'temrax.config.json': before.read(),
        'package.json': JSON.stringify(manifest),
        'src/sum.test.js': '',
      },
      [],
      cures.notFound(['vitest']),
    ],
    [
      'a type check whose compiler no lockfile names',
      { ...NODE, 'tsconfig.json': '{}' },
      [],
      cures.checksUnread('launcher_unknown', 'pnpm-lock.yaml'),
    ],
    [
      'a type check whose compiler is not installed',
      {
        ...NODE,
        'package.json': JSON.stringify(typed),
        'package-lock.json': JSON.stringify({
          lockfileVersion: 3,
          packages: { '': typed, 'node_modules/typescript': compiler },
        }),
        'tsconfig.json': '{}',
      },
      [],
      cures.notInstalled(['typescript']),
    ],
    ['a Python test', PYTHON, [], undefined],
    ['no Python test', { 'pyproject.toml': '' }, [], cures.noPythonTest],
    ['a command on PATH', {}, make('git version'), undefined],
    ['a command that is not', {}, make('invented-tool'), cures.notOnPath('invented-tool')],
  ];
  const said: Record<string, readonly [string, string]> = {};
  let nextRow = 0;
  const checkRow = async ([label, files, options, hint]: (typeof rows)[number]) => {
    const world = project(t, files);
    const { exit, answer } = await world.init(...options);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.hint, hint, label);
    const kept = files['temrax.config.json'] !== undefined;
    assert.equal(answer.changed.includes('temrax.config.json'), !kept, label);
    assert.ok(!world.untouched(), label);
    // Run again it finds its own files and says the same.
    assert.equal((await world.init()).answer.hint, hint, label);
    if (hint === undefined || options.length > 0) return;
    // So does a first verification.
    const first = await world.verify('run');
    assert.equal(first.exit, EXIT.domainBlocked, label);
    assert.equal(first.line.hint ?? first.line.detail?.hint, hint, JSON.stringify(first.line));
    said[label] = [first.line.reason, first.line.hint === undefined ? 'detail.hint' : 'hint'];
    if (label !== 'a test tool that is not installed') return;
    // Planning alone cannot list the tests of such a tool, either.
    const { line } = await world.verify('plan');
    assert.deepEqual([line.stage, line.hint], ['inventory', cures.notListed]);
  };
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (nextRow < rows.length) await checkRow(rows[nextRow++]!);
    }),
  );
  // A plan that cannot be made stops before the run. A tool that is missing stops the run itself.
  assert.deepEqual(said, {
    ...Object.fromEntries(
      Object.keys(said).map((label) => [label, ['adapter_refused', 'detail.hint']]),
    ),
    'a test tool that is not installed': ['inventory_missing', 'hint'],
    'a type check whose compiler is not installed': ['runner_unqualified', 'hint'],
  });
  // A runner without a preset is refused before anything is written, so the project can be set up
  // at once with the command that the message asks for.
  const other = project(t, { ...NODE, ...script('ava') });
  const { exit, answer } = await other.init();
  assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'stack_unsupported']);
  assert.match(String(answer.message), /Name its test command.*--test-command .*--test-reports/u);
  assert.ok(other.untouched() && !existsSync(join(other.folder, 'temrax.config.json')));
  assert.equal((await other.init(...make('git version'))).exit, EXIT.passed);
});
