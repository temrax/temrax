// The router runs without the observer: Node's own resolver lists every import that loading the
// router entry makes, and the test judges those imports, never the text of a folder name. No
// specifier names the observer or the telemetry package, and every loaded file lies below the real
// folder of the router or of one of its declared packages.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const routerRoot = new URL('../', import.meta.url);
const packagesRoot = new URL('../../', import.meta.url);
const DECLARED = ['router', 'schema', 'core', 'pricing', 'supervisor'];
const FORBIDDEN = ['@temrax/observer', '@temrax/telemetry'];

interface Loaded {
  readonly specifier: string;
  readonly url: string;
}

// The real folder of a package of this repository, as a file URL ending with a separator.
const packageRoot = (name: string) =>
  pathToFileURL(realpathSync(fileURLToPath(new URL(`${name}/`, packagesRoot)))).href + '/';

const namesPackage = (specifier: string, name: string) =>
  specifier === name || specifier.startsWith(`${name}/`);

// Every import the router made that breaks its isolation, as readable lines; empty when none.
// Folders are compared case-insensitively, as Windows and macOS name them.
function isolationBreaches(loaded: readonly Loaded[], roots: readonly string[]): string[] {
  const breaches: string[] = [];
  for (const { specifier, url } of loaded) {
    if (FORBIDDEN.some((name) => namesPackage(specifier, name)))
      breaches.push(`forbidden import ${specifier}`);
    if (url.startsWith('node:')) continue;
    if (!roots.some((root) => url.toLowerCase().startsWith(root.toLowerCase())))
      breaches.push(`outside the declared packages: ${url}`);
  }
  return breaches;
}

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
    'registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); seen.push({ specifier, url: resolved.url }); return resolved; } });',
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
  const loaded: Loaded[] = JSON.parse(child.stdout);
  assert.ok(loaded.length > 10);
  // The router does import its declared packages by name, so the specifiers are really judged.
  assert.ok(loaded.some(({ specifier }) => specifier.startsWith('@temrax/schema')));
  assert.deepEqual(isolationBreaches(loaded, DECLARED.map(packageRoot)), []);
});

test('the judgement reads imports, not folder names: a folder named observer is no breach', () => {
  const roots = DECLARED.map((name) => `file:///work/observer-copy/packages/${name}/`);
  const own = {
    specifier: './view/view.ts',
    url: 'file:///work/observer-copy/packages/router/src/view/view.ts',
  };
  const schema = {
    specifier: '@temrax/schema',
    url: 'file:///work/observer-copy/packages/schema/src/schema.ts',
  };
  const builtin = { specifier: 'node:crypto', url: 'node:crypto' };
  assert.deepEqual(isolationBreaches([own, schema, builtin], roots), []);
  // Refused twins: a file of the observer or telemetry package, and an import naming either.
  const observerFile = {
    specifier: '../../observer/src/index.ts',
    url: 'file:///work/observer-copy/packages/observer/src/index.ts',
  };
  const telemetryFile = {
    specifier: './shared.ts',
    url: 'file:///work/plain/packages/telemetry/src/index.ts',
  };
  assert.deepEqual(isolationBreaches([observerFile], roots), [
    'outside the declared packages: file:///work/observer-copy/packages/observer/src/index.ts',
  ]);
  assert.equal(isolationBreaches([telemetryFile], roots).length, 1);
  for (const specifier of ['@temrax/observer', '@temrax/telemetry/read', '@temrax/observer/x'])
    assert.deepEqual(isolationBreaches([{ specifier, url: own.url }], roots), [
      `forbidden import ${specifier}`,
    ]);
  // A package whose name only begins like a forbidden one is judged by its folder alone.
  assert.deepEqual(
    isolationBreaches([{ specifier: '@temrax/observers', url: own.url }], roots),
    [],
  );
});
