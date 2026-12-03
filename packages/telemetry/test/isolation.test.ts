// The adapters depend on `schema` and `core` only (dependency table row 3): Node's own resolver
// lists every module that loading the package entry reaches, and none belongs to the router, the
// observer, a client or any other package.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot = new URL('../', import.meta.url);
const packagesRoot = new URL('../../', import.meta.url);

test('the telemetry package declares and loads only its own, schema and core modules', () => {
  const manifest = JSON.parse(readFileSync(new URL('package.json', packageRoot), 'utf8'));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@temrax/core', '@temrax/schema']);
  for (const field of ['peerDependencies', 'optionalDependencies', 'devDependencies'])
    assert.equal(manifest[field], undefined, field);

  const entry = new URL('src/index.ts', packageRoot).href;
  const script = [
    "import { registerHooks } from 'node:module';",
    'const seen = [];',
    'registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); seen.push(resolved.url); return resolved; } });',
    `await import(${JSON.stringify(entry)});`,
    'process.stdout.write(JSON.stringify(seen));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: fileURLToPath(packageRoot),
    encoding: 'utf8',
    env: {},
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const urls: string[] = JSON.parse(child.stdout);
  assert.ok(urls.length > 5);
  const allowed = ['telemetry', 'schema', 'core'].map(
    (name) =>
      pathToFileURL(realpathSync(fileURLToPath(new URL(`${name}/`, packagesRoot)))).href + '/',
  );
  for (const url of urls) {
    if (url.startsWith('node:')) continue;
    assert.ok(
      allowed.some((root) => url.toLowerCase().startsWith(root.toLowerCase())),
      `outside the declared packages: ${url}`,
    );
    assert.doesNotMatch(url, /\/(?:router|observer|supervisor|client-[a-z]+)\//iu, url);
  }
});
