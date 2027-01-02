// Only the installation of a named workspace member matters. A shared cache or a link
// to an ordinary dependency says nothing about which checkout the tests import.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve, sep } from 'node:path';
import { isInside } from '@temrax/core/project-files';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { GitRepository } from '@temrax/verify';
import { indexedEntries } from './commands/run-command.ts';
import { CliRefusal } from './outcome.ts';
import {
  classifyPackageManager,
  isRecord,
  manifestPath,
  readManifest,
  workspaceFolders,
  yarnNodeLinker,
  type Manifest,
} from './presets/javascript-project.ts';

// Only Git paths and fixed filenames from the preset. Walk each parent without following
// links. On Windows canonicalising the root and each manifest costs more than reading them.
function reader(repository: string) {
  return (path: string): string | null => {
    try {
      let folder = repository;
      const parts = path.split('/');
      const file = parts.pop()!;
      for (const part of parts) {
        folder = join(folder, part);
        if (!lstatSync(folder).isDirectory()) return null;
      }
      const full = join(folder, file);
      const stat = lstatSync(full);
      return stat.isFile() && stat.size <= 1024 * 1024 ? readFileSync(full, 'utf8') : null;
    } catch {
      return null;
    }
  };
}

function entries(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

function explicitPath(manifest: Manifest | null, name: string) {
  return dependencyFields.some((field) => {
    const deps = manifest?.[field];
    const value = isRecord(deps) ? deps[name] : undefined;
    return typeof value === 'string' && /^(?:file|link):/u.test(value);
  });
}

// Go selects the nearest go.work, including one ignored by Git. An external module
// is an ordinary dependency unless this checkout declares the same module path.
function checkGo(repository: string, cwd: string, paths: readonly string[]) {
  const read = reader(repository);
  let dir = cwd;
  let work = read(posix.join(dir, 'go.work'));
  while (work === null && dir !== posix.dirname(dir)) {
    dir = posix.dirname(dir);
    work = read(posix.join(dir, 'go.work'));
  }
  if (!work) return;
  const moduleName = (source: string | null) =>
    /^\s*module\s+["`]?([^\s"`]+)/mu.exec(source ?? '')?.[1];
  const root = realpathSync.native(repository);
  let block = '';
  for (const raw of work.split(/\r?\n/u)) {
    const line = raw.replace(/\/\/.*$/u, '').trim();
    if (line === ')') {
      block = '';
      continue;
    }
    const entry = block ? block + ' ' + line : line;
    const open = /^(use|replace)\s+\($/u.exec(line);
    if (open) {
      block = open[1]!;
      continue;
    }
    const match = /^(?:use|replace\s+.+?\s*=>)\s+("[^"]+"|`[^`]+`|\S+)$/u.exec(entry);
    if (!match) continue;
    let target: string;
    try {
      target = realpathSync.native(resolve(root, dir, match[1]!.replace(/^["`]|["`]$/gu, '')));
    } catch {
      continue;
    }
    if (target === root || isInside(root, target)) continue;
    const name = moduleName(reader(target)('go.mod'));
    if (!name) continue;
    const local = paths.find(
      (path) =>
        posix.basename(path) === 'go.mod' &&
        !/(^|\/)(vendor|testdata|node_modules)\//u.test(path) &&
        moduleName(read(path)) === name,
    );
    if (local)
      throw new CliRefusal(
        'workspace_outside_checkout',
        `Go module ${JSON.stringify(name)} resolves to folder ${JSON.stringify(basename(target))} outside this checkout. In ${JSON.stringify(posix.join(dir, 'go.work'))} select ${JSON.stringify(posix.dirname(local))} from this checkout and run "temrax verify check".`,
      );
  }
}

// Composer builds the root package's autoload paths from the real vendor folder.
function checkComposer(repository: string, folder: string) {
  const project = join(repository, folder);
  const manifest = readManifest(reader(project), 'composer.json');
  if (
    !manifest ||
    !['autoload', 'autoload-dev'].some(
      (field) => isRecord(manifest[field]) && Object.keys(manifest[field]).length,
    )
  )
    return;
  const config = manifest['config'];
  if (isRecord(config) && config['vendor-dir'] !== undefined && config['vendor-dir'] !== 'vendor')
    return;
  let vendor: string;
  try {
    vendor = realpathSync.native(join(project, 'vendor'));
    if (!lstatSync(join(vendor, 'autoload.php')).isFile()) return;
  } catch {
    return;
  }
  if (!isInside(realpathSync.native(repository), vendor))
    throw new CliRefusal(
      'workspace_outside_checkout',
      `Composer in ${JSON.stringify(folder)} uses vendor from folder ${JSON.stringify(basename(dirname(vendor)))} outside this checkout. Give this worktree its own vendor folder and run "composer install" in ${JSON.stringify(folder)}.`,
    );
}

/** Inspect the installed names once per importer, without probing every possible pair. */
export async function checkWorkspaceSources(
  { repository, git }: GitRepository,
  commands: readonly TestCommandConfig[] = [],
): Promise<void> {
  for (const { tool, cwd } of commands)
    if (tool === 'php' || tool === 'composer') checkComposer(repository, cwd ?? '.');
  const read = reader(repository);
  const go = commands.filter(({ tool }) => tool === 'go');
  // A command can run in a member below the directory declaring the workspaces.
  const bases = new Set(['.']);
  for (const { cwd } of commands)
    for (let dir = cwd ?? '.'; !bases.has(dir); dir = posix.dirname(dir)) bases.add(dir);
  const node = [...bases].filter(
    (base) =>
      readManifest(read, manifestPath(base))?.['workspaces'] ||
      read(posix.join(base, 'pnpm-workspace.yaml')) !== null,
  );
  if (!node.length && !go.length) return;
  let paths: string[];
  try {
    paths = indexedEntries(repository, git).map((entry) => entry.path);
  } catch {
    return;
  }
  for (const { cwd } of go) checkGo(repository, cwd ?? '.', paths);
  for (const base of node) {
    const prefix = base + '/';
    const local =
      base === '.'
        ? paths
        : paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
    await checkNode(repository, base, local);
  }
}

// A nested workspace can inherit the link mode from the checkout root.
function usesPlugAndPlay(repository: string, base: string) {
  const read = reader(repository);
  for (let dir = base; ; dir = posix.dirname(dir)) {
    const linker = yarnNodeLinker(read(posix.join(dir, '.yarnrc.yml')));
    if (linker) return linker === 'pnp';
    if (['.pnp.cjs', '.pnp.mjs'].some((file) => existsSync(join(repository, dir, file))))
      return true;
    if (dir === posix.dirname(dir)) return false;
  }
}

async function checkNode(repository: string, base: string, paths: readonly string[]) {
  const read = reader(join(repository, base));
  const root = readManifest(read, 'package.json');
  const folders = workspaceFolders(paths, read, root);
  if (typeof folders === 'string' || !folders.length) return;
  const manifests = new Map<string, Manifest | null>([['.', root]]);
  const names = new Set<string>();
  const scopes = new Set<string>();
  for (const folder of folders) {
    // Node also searches node_modules on the way from a member to the root.
    for (let dir = posix.dirname(folder); !manifests.has(dir); dir = posix.dirname(dir))
      manifests.set(dir, readManifest(read, manifestPath(dir)));
    const manifest = readManifest(read, manifestPath(folder));
    manifests.set(folder, manifest);
    const name = manifest?.['name'];
    if (typeof name !== 'string') continue;
    names.add(name);
    if (name.startsWith('@')) scopes.add(name.split('/')[0]!);
  }
  const checkout = realpathSync.native(repository);
  const places = [...manifests].map(([folder, manifest]) => ({
    folder: posix.join(base, folder),
    modules: join(checkout, base, folder, 'node_modules'),
    manifest,
    above: false,
  }));
  // npm and Yarn Classic link every member at the root. Other managers may
  // leave unrequested members unlinked even after a complete installation.
  const manager = classifyPackageManager(paths, read, root, folders);
  const importers = ['.', ...folders];
  const linksAll = typeof manager !== 'string' && (manager.pm === 'npm' || manager.pm === 'yarn1');
  // Without any installation Node can inherit even undeclared members.
  const checkAll =
    linksAll ||
    !importers.some((folder) => {
      try {
        const entry = lstatSync(join(checkout, base, folder, 'node_modules'), {
          throwIfNoEntry: false,
        });
        return entry?.isDirectory() || entry?.isSymbolicLink();
      } catch {
        return false;
      }
    });
  const missing = new Set<string>(checkAll ? names : []);
  if (!checkAll) {
    for (const folder of importers) {
      const manifest = manifests.get(folder);
      for (const field of dependencyFields) {
        const deps = manifest?.[field];
        if (!isRecord(deps)) continue;
        for (const name of Object.keys(deps)) if (names.has(name)) missing.add(name);
      }
    }
  }
  for (let dir = join(checkout, base); dir !== dirname(dir); dir = dirname(dir))
    places.push({
      folder: relative(checkout, dirname(dir)).split(sep).join('/') || '.',
      modules: join(dirname(dir), 'node_modules'),
      manifest: null,
      above: true,
    });
  for (const { folder, modules, manifest, above } of places) {
    if (above && !missing.size) break;
    const installed = entries(modules).flatMap((entry) =>
      scopes.has(entry)
        ? entries(join(modules, entry)).map((child) => entry + '/' + child)
        : [entry],
    );
    const wanted = above ? missing : names;
    const members = installed.filter((name) => wanted.has(name) && !explicitPath(manifest, name));
    for (const name of installed) missing.delete(name);
    if (!members.length) continue;
    // On Windows a relative package link behind a junction can resolve from
    // the junction's spelling. Node imports it from the actual directory.
    const directory = await realpath(modules).catch(() => null);
    const links = await Promise.all(
      members.map(async (name) => ({
        name,
        target: await realpath(join(directory ?? modules, name)).catch(() => null),
      })),
    );
    const localInstallation = directory !== null && isInside(checkout, directory);
    for (const { name, target } of links) {
      if (!target || target === checkout || isInside(checkout, target)) continue;
      // A shared store is fine only through this checkout's own installation.
      if (localInstallation && target.split(sep).includes('node_modules')) continue;
      if (typeof manager === 'string' && usesPlugAndPlay(repository, base)) return;
      const install =
        typeof manager === 'string'
          ? "install dependencies with the project's package manager"
          : `run "${manager.pm.startsWith('yarn') ? 'yarn' : manager.pm} install"`;
      throw new CliRefusal(
        'workspace_outside_checkout',
        `Workspace package ${JSON.stringify(name)} in ${JSON.stringify(folder)} resolves to folder ${JSON.stringify(basename(target))} outside this checkout. Give this worktree its own node_modules and ${install} in ${JSON.stringify(base)}.`,
      );
    }
  }
}
