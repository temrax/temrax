// The library example in the README compiles against the router's public entries: the TypeScript
// compiler checks the README's code block as written, so the documentation follows the API.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);

function example(readme: string): string {
  const section = readme.slice(readme.indexOf('\n## Use as a library\n'));
  const match = /\n```ts\n([\s\S]*?)\n```\n/.exec(section);
  assert.ok(match, 'the library section has a TypeScript example');
  return (match[1] as string) + '\n';
}

function check(source: string): { status: number | null; output: string } {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-readme-'));
  try {
    const entry = (path: string) => [join(root, path).replaceAll('\\', '/')];
    writeFileSync(join(scratch, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(scratch, 'example.ts'), source);
    writeFileSync(
      join(scratch, 'tsconfig.json'),
      JSON.stringify({
        extends: join(root, 'tsconfig.json').replaceAll('\\', '/'),
        compilerOptions: {
          typeRoots: [join(root, 'node_modules/@types').replaceAll('\\', '/')],
          paths: {
            '@temrax/router': entry('packages/router/src/index.ts'),
            '@temrax/core/config': entry('packages/core/src/config.ts'),
            '@temrax/pricing': entry('packages/pricing/src/index.ts'),
          },
        },
        files: ['example.ts'],
        include: [],
      }),
    );
    const run = spawnSync(process.execPath, [compiler, '-p', scratch], { encoding: 'utf8' });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('the README library example type-checks against the public router API', () => {
  const readme = readFileSync(join(root, 'packages/router/README.md'), 'utf8');
  const result = check(example(readme));
  assert.equal(result.status, 0, result.output);
});

test('the same check refuses an example that uses the API wrongly', () => {
  const readme = readFileSync(join(root, 'packages/router/README.md'), 'utf8');
  const broken = example(readme).replace(
    "operation: 'review',\n    configuredRoute",
    "operation: 'merge',\n    configuredRoute",
  );
  assert.notEqual(broken, example(readme));
  const result = check(broken);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /merge/);
});
