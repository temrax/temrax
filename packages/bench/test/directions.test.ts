import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkWorkspace } from './workspace-directions.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const register = readFileSync(join(root, 'docs/architecture/README.md'), 'utf8');

test('every workspace declaration and direct package import follows the architecture register', () =>
  checkWorkspace(root, register));

test('direct edges permit a transitive chain and reject a backward declaration and undeclared source references', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-edges-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const packages = join(scratch, 'packages');
  function component(name: string, targets: string[], source: string) {
    const directory = join(packages, name);
    mkdirSync(join(directory, 'src'), { recursive: true });
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({
        name: '@temrax/' + name,
        version: '0.0.0',
        type: 'module',
        exports: { '.': './src/index.ts' },
        dependencies: Object.fromEntries(
          targets.map((target) => ['@temrax/' + target, 'workspace:0.0.0']),
        ),
      }),
    );
    writeFileSync(join(directory, 'src/index.ts'), source);
  }
  writeFileSync(
    join(scratch, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { module: 'nodenext', types: [] },
      include: ['packages/*/src/*.ts'],
    }),
  );
  component('schema', [], 'export const value=1');
  component('core', ['schema'], "export {value} from '@temrax/schema'");
  component('pricing', ['core'], "export {value} from '@temrax/core'");
  const scope = join(scratch, 'node_modules/@temrax');
  mkdirSync(scope, { recursive: true });
  for (const name of ['schema', 'core', 'pricing'])
    symlinkSync(join(packages, name), join(scope, name), 'junction');
  checkWorkspace(scratch, register);
  component('schema', ['pricing'], 'export const value=1');
  assert.throws(
    () => checkWorkspace(scratch, register),
    /Forbidden edge @temrax\/schema -> @temrax\/pricing/,
  );
  component('schema', [], 'export const value=1');
  for (const reference of [
    "export {value} from '@temrax/schema'",
    "import.meta.resolve('@temrax/schema')",
  ]) {
    component('pricing', ['core'], reference);
    assert.throws(() => checkWorkspace(scratch, register), /Undeclared import/);
  }
  component('pricing', ['core'], "export {value} from '../../core/src/index.ts'");
  assert.throws(() => checkWorkspace(scratch, register), /public entry/);
});
