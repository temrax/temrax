import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const windows = process.platform === 'win32';
function command(program: string, args: string[], cwd: string) {
  execFileSync(
    windows ? 'cmd.exe' : program,
    windows ? ['/d', '/c', program + '.cmd', ...args] : args,
    {
      cwd,
      stdio: 'pipe',
      env: {
        ...process.env,
        NODE_PATH: '',
        NODE_OPTIONS: '',
        npm_config_registry: 'https://registry.invalid',
      },
    },
  );
}

test('packed core and schema expose compiled entries to an offline consumer', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-core-pack-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'workspace');
  const consumer = join(scratch, 'consumer');
  mkdirSync(consumer);
  for (const file of [
    'package.json',
    'tsconfig.json',
    'pnpm-workspace.yaml',
    'scripts/build-package.ts',
    'LICENSE',
    'NOTICE',
  ])
    cpSync(join(root, file), join(stage, file));
  symlinkSync(join(root, 'node_modules'), join(stage, 'node_modules'), 'junction');
  for (const name of ['schema', 'core']) {
    for (const file of ['package.json', 'src'])
      cpSync(join(root, 'packages', name, file), join(stage, 'packages', name, file), {
        recursive: true,
      });
  }
  // Every schema file the schema package exports, as the packed package ships it.
  for (const schema of Object.keys(
    JSON.parse(readFileSync(join(root, 'packages/schema/package.json'), 'utf8')).exports,
  )
    .filter((entry: string) => entry.endsWith('.schema.json'))
    .map((entry: string) => entry.slice(2)))
    cpSync(join(root, 'packages/schema', schema), join(stage, 'packages/schema', schema));
  const scope = join(stage, 'packages/core/node_modules/@temrax');
  mkdirSync(scope, { recursive: true });
  symlinkSync(join(stage, 'packages/schema'), join(scope, 'schema'), 'junction');
  for (const name of ['schema', 'core'])
    command(
      'pnpm',
      ['pack', '--pack-destination', '../../../consumer'],
      join(stage, 'packages', name),
    );
  // The version the workspace carries: 0.0.0 until a release sets it, then the release version.
  const { version } = JSON.parse(readFileSync(join(root, 'packages/core/package.json'), 'utf8'));
  writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}');
  command(
    'npm',
    [
      'install',
      '--offline',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--cache',
      './empty-cache',
      `./temrax-schema-${version}.tgz`,
      `./temrax-core-${version}.tgz`,
    ],
    consumer,
  );
  const installed = JSON.parse(
    readFileSync(join(consumer, 'node_modules/@temrax/core/package.json'), 'utf8'),
  );
  assert.equal(installed.dependencies['@temrax/schema'], version);
  assert.match(installed.exports['.'].types, /\.d\.ts$/);
  assert.match(installed.exports['.'].default, /\.js$/);
  assert.match(installed.exports['./config'].types, /\.d\.ts$/);
  assert.match(installed.exports['./config'].default, /\.js$/);
  const result =
    '{"schemaVersion":1,"job":"toy-pack","operation":"review","route":"api-first","status":"blocked","binding":null,"attempts":[],"cause":"fixture_stop"}';
  const program = `import assert from 'node:assert/strict'; import {readResultMessage} from '@temrax/core'; assert.equal(readResultMessage(${JSON.stringify(result)}).job, 'toy-pack'); for (const schemaVersion of [2,4]) assert.throws(() => readResultMessage(JSON.stringify({schemaVersion})), {code:'unsupported_version'});`;
  execFileSync(process.execPath, ['--input-type=module', '--eval', program], { cwd: consumer });
  writeFileSync(
    join(consumer, 'consumer.ts'),
    "import type { AccessPolicy, ProbeReport } from '@temrax/core'; export type Contract = AccessPolicy | ProbeReport;",
  );
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'nodenext',
        typeRoots: [join(root, 'node_modules/@types')],
      },
      files: ['consumer.ts'],
    }),
  );
  const compiler = fileURLToPath(
    new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
  );
  execFileSync(process.execPath, [compiler, '-p', consumer], { cwd: consumer });
});
