// Resolve from the fresh npm project. A missing optional package must never
// fall back to a checkout, a global installation or the other architecture.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const version = '0.10.0';
export const registry = 'https://registry.npmjs.org/';
export const digest = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

interface Package {
  name: string;
  version: string;
  resolved: string;
  entry: string;
}

export function validate(root: string, checkout: string, arch: string, packages: Package[]) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error('mismatched keeper architecture: ' + arch);
  if (root === checkout || root.startsWith(checkout + sep))
    throw new Error('checkout-based installation at ' + root);
  const keeper = '@temrax/keeper-darwin-' + arch;
  for (const [name, suffix] of [
    ['temrax', 'dist/src/main.js'],
    ['@temrax/supervisor', 'dist/src/posix/index.js'],
    [keeper, 'dist/keeper'],
  ] as const) {
    const pkg = packages.find((p) => p.name === name);
    if (!pkg) {
      if (name === keeper && packages.some((p) => p.name.startsWith('@temrax/keeper-darwin-')))
        throw new Error('mismatched ' + name);
      throw new Error('missing ' + name);
    }
    if (pkg.version !== version) throw new Error('mismatched ' + name);
    const tarball = name.split('/').at(-1) + '-' + version + '.tgz';
    if (
      pkg.resolved !== registry + name + '/-/' + tarball ||
      pkg.entry !== join(root, 'node_modules', name, suffix)
    )
      throw new Error('checkout-based, non-registry or redirected ' + name);
  }
}

export function installation(root: string, checkout: string, arch: string) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
  const keeper = '@temrax/keeper-darwin-' + arch;
  function inspect(name: string, suffix: string) {
    const dir = join(root, 'node_modules', name);
    const file = join(dir, 'package.json');
    const entry = join(dir, suffix);
    if (!existsSync(file) || !existsSync(entry)) {
      if (
        name === keeper &&
        existsSync(
          join(
            root,
            'node_modules',
            '@temrax',
            'keeper-darwin-' + (arch === 'arm64' ? 'x64' : 'arm64'),
          ),
        )
      )
        throw new Error('mismatched ' + name);
      throw new Error('missing ' + name);
    }
    if (realpathSync.native(file) !== file || lock['node_modules/' + name]?.link)
      throw new Error('checkout-based or redirected ' + name);
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    const record = lock['node_modules/' + name];
    if (manifest.name !== name || record?.version !== manifest.version)
      throw new Error('mismatched ' + name);
    return {
      name,
      entry: realpathSync.native(entry),
      version: String(manifest.version),
      resolved: String(record.resolved),
    };
  }
  const cli = inspect('temrax', 'dist/src/main.js');
  const supervisor = inspect('@temrax/supervisor', 'dist/src/posix/index.js');
  const helper = inspect(keeper, 'dist/keeper');
  const packages = [cli, supervisor, helper];
  validate(root, checkout, arch, packages);
  const resolve = createRequire(cli.entry).resolve;
  const posix = resolve('@temrax/supervisor/posix');
  const host = resolve('@temrax/supervisor/host');
  if (
    posix !== supervisor.entry ||
    host !== join(root, 'node_modules', '@temrax', 'supervisor', 'dist', 'src', 'host.js')
  )
    throw new Error('redirected @temrax/supervisor export');
  if (
    createRequire(posix).resolve(keeper + '/package.json') !==
    join(root, 'node_modules', keeper, 'package.json')
  )
    throw new Error('redirected ' + keeper);
  return {
    packages,
    cli: cli.entry,
    keeper: helper.entry,
    posix: pathToFileURL(posix).href,
    host: pathToFileURL(host).href,
  };
}

export type Installation = ReturnType<typeof installation>;
