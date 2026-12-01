// The router runs without the observer: Node's own resolver lists every module that loading the
// router entry reaches, and none of them belongs to an observer or to a package outside the
// router's declared dependencies.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const routerRoot = new URL('../', import.meta.url);
const packagesRoot = new URL('../../', import.meta.url);

test('the router declares no observer and loads only its own, schema, core, pricing and supervisor modules', () => {
  const manifest = JSON.parse(readFileSync(new URL('package.json', routerRoot), 'utf8'));
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@temrax/core',
    '@temrax/pricing',
    '@temrax/schema',
    '@temrax/supervisor',
  ]);
  assert.equal(manifest.peerDependencies, undefined);
  assert.equal(manifest.optionalDependencies, undefined);

  const entry = new URL('src/index.ts', routerRoot).href;
  const script = [
    "import { registerHooks } from 'node:module';",
    'const seen = [];',
    'registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); seen.push(resolved.url); return resolved; } });',
    `await import(${JSON.stringify(entry)});`,
    'process.stdout.write(JSON.stringify(seen));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: fileURLToPath(routerRoot),
    encoding: 'utf8',
    env: {},
    timeout: 60_000,
  });
  assert.equal(child.status, 0, child.stderr);
  const urls: string[] = JSON.parse(child.stdout);
  assert.ok(urls.length > 10);
  const allowed = ['router', 'schema', 'core', 'pricing', 'supervisor'].map(
    (name) =>
      pathToFileURL(realpathSync(fileURLToPath(new URL(`${name}/`, packagesRoot)))).href + '/',
  );
  for (const url of urls) {
    assert.ok(!/observer/iu.test(url), url);
    if (url.startsWith('node:')) continue;
    assert.ok(
      allowed.some((root) => url.toLowerCase().startsWith(root.toLowerCase())),
      `outside the declared packages: ${url}`,
    );
  }
});
