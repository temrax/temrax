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
  for (const schema of [
    'result-v1.schema.json',
    'config-v1.schema.json',
    'config-v2.schema.json',
    'config-v3.schema.json',
    'config-v4.schema.json',
    'config-v5.schema.json',
    'observer-event-v1.schema.json',
    'slot-state-v1.schema.json',
    'verify-contract-head-v1.schema.json',
    'verify-contract-head-v2.schema.json',
    'verify-step-v1.schema.json',
    'verify-base-plan-v1.schema.json',
    'verify-plan-scaffold-v1.schema.json',
    'verify-plan-approval-v1.schema.json',
    'verify-dispatch-v1.schema.json',
    'verify-step-record-v1.schema.json',
    'verify-green-record-v1.schema.json',
    'verify-marker-v1.schema.json',
    'stack-request-v1.schema.json',
    'stack-response-v1.schema.json',
    'verify-result-v1.schema.json',
    'ci-dispatch-v1.schema.json',
    'ci-shard-result-v1.schema.json',
  ])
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
      './temrax-schema-0.0.0.tgz',
      './temrax-core-0.0.0.tgz',
    ],
    consumer,
  );
  const installed = JSON.parse(
    readFileSync(join(consumer, 'node_modules/@temrax/core/package.json'), 'utf8'),
  );
  assert.equal(installed.dependencies['@temrax/schema'], '0.0.0');
  assert.match(installed.exports['.'].types, /\.d\.ts$/);
  assert.match(installed.exports['.'].default, /\.js$/);
  assert.match(installed.exports['./config'].types, /\.d\.ts$/);
  assert.match(installed.exports['./config'].default, /\.js$/);
  const result =
    '{"schemaVersion":1,"job":"toy-pack","operation":"review","route":"api-first","status":"blocked","binding":null,"attempts":[],"cause":"fixture_stop"}';
  const program = `import assert from 'node:assert/strict'; import {readResultMessage} from '@temrax/core'; assert.equal(readResultMessage(${JSON.stringify(result)}).job, 'toy-pack'); assert.throws(() => readResultMessage('{"schemaVersion":2}'), {code:'unsupported_version'});`;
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
