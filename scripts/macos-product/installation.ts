// Resolve from the fresh npm project. A missing optional package must never
// fall back to a checkout, a global installation or the other architecture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Release } from './release.ts';

export const digest = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

function size(folder: string): number {
  return readdirSync(folder).reduce((total, name) => {
    const path = join(folder, name);
    const stat = lstatSync(path);
    if (stat.isDirectory() && name !== 'node_modules') return total + size(path);
    assert(stat.isFile(), 'Unexpected package entry ' + name);
    return total + stat.size;
  }, 0);
}

export function installation(root: string, checkout: string, arch: string, release: Release) {
  assert(arch === 'arm64' || arch === 'x64', 'Unexpected Mac architecture');
  if (root === checkout || root.startsWith(checkout + sep))
    throw new Error('checkout-based installation at ' + root);
  const modules = join(root, 'node_modules');
  const keeper = '@temrax/keeper-darwin-' + arch;
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages;
  assert.deepEqual(
    Object.keys(lock).sort(),
    ['', ...release.names.map((name) => 'node_modules/' + name)],
    'Unexpected lock packages',
  );
  const wanted = release.names.filter(
    (name) => !name.startsWith('@temrax/keeper-') || name === keeper,
  );
  const present = readdirSync(modules)
    .filter((name) => !['.bin', '.package-lock.json'].includes(name))
    .flatMap((name) =>
      name === '@temrax'
        ? readdirSync(join(modules, name)).map((child) => name + '/' + child)
        : [name],
    );
  assert.deepEqual(present.sort(), wanted, 'Unexpected installed packages');
  const packages = release.packages.map((expected) => {
    const { name, version, resolved, integrity, unpackedSize } = expected;
    const record = lock['node_modules/' + name];
    assert(
      !record.link &&
        record.version === version &&
        record.resolved === resolved &&
        record.integrity === integrity,
      'Unexpected lock record for ' + name,
    );
    const installed = wanted.includes(name);
    if (installed) {
      const folder = join(modules, name);
      const file = join(folder, 'package.json');
      assert.equal(realpathSync.native(file), file, 'Redirected ' + name);
      const manifest = JSON.parse(readFileSync(file, 'utf8'));
      assert(
        manifest.name === name && manifest.version === version,
        'Unexpected manifest for ' + name,
      );
      assert.equal(size(folder), unpackedSize, 'Wrong unpacked size for ' + name);
    }
    return { ...expected, installed };
  });
  const cli = join(modules, 'temrax', 'dist/src/main.js');
  const supervisor = join(modules, '@temrax/supervisor', 'dist/src/posix/index.js');
  const helper = join(modules, keeper, 'dist/keeper');
  for (const entry of [cli, supervisor, helper]) assert.equal(realpathSync.native(entry), entry);
  assert.equal(digest(helper), release.keeper, 'Keeper differs from release tag');
  const resolve = createRequire(cli).resolve;
  const posix = resolve('@temrax/supervisor/posix');
  const host = resolve('@temrax/supervisor/host');
  if (
    posix !== supervisor ||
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
    cli,
    keeper: helper,
    posix: pathToFileURL(posix).href,
    host: pathToFileURL(host).href,
  };
}

export type Installation = ReturnType<typeof installation>;
