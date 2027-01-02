// Only the installation of a named workspace member matters. A shared cache or a link
// to an ordinary dependency says nothing about which checkout the tests import.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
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

function directoryReader() {
  const cache = new Map<string, string[]>();
  return (folder: string) => {
    const cached = cache.get(folder);
    if (cached) return cached;
    let contents: string[];
    try {
      contents = readdirSync(folder);
    } catch {
      contents = [];
    }
    cache.set(folder, contents);
    return contents;
  };
}

const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];

function declarations(manifest: Manifest | null) {
  const declared = new Map<string, 'path' | 'workspace' | 'other'>();
  for (const field of dependencyFields) {
    const deps = manifest?.[field];
    if (!isRecord(deps)) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version === 'string' && /^(?:file|link):/u.test(version))
        declared.set(name, 'path');
      else if (
        typeof version === 'string' &&
        version.startsWith('workspace:') &&
        declared.get(name) !== 'path'
      )
        declared.set(name, 'workspace');
      else if (!declared.has(name)) declared.set(name, 'other');
    }
  }
  return declared;
}

// A linked worktree points at <common git dir>/worktrees/<id>. A submodule's
// .git file points into modules instead. Never follow the pointer.
function inCheckout(root: string, target: string, cache = new Map<string, boolean>()) {
  if (!isInside(root, target)) return false;
  for (let folder = target; relative(root, folder) !== ''; folder = dirname(folder)) {
    let linked = cache.get(folder);
    if (linked === undefined) {
      const pointer = reader(folder)('.git');
      const gitdir = pointer && /^gitdir: (.+)/u.exec(pointer)?.[1];
      const parts = gitdir ? resolve(folder, gitdir).split(sep) : [];
      const admin = parts.lastIndexOf('.git');
      // A submodule can itself be named worktrees/price.
      linked = parts.at(-2) === 'worktrees' && (admin < 0 || admin === parts.length - 3);
      cache.set(folder, linked);
    }
    if (linked) return false;
  }
  return true;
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
    if (target === root || inCheckout(root, target)) continue;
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
  if (!inCheckout(realpathSync.native(repository), vendor))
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
  const entries = directoryReader();
  for (const base of node) {
    const prefix = base + '/';
    const local =
      base === '.'
        ? paths
        : paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
    await checkNode(repository, base, local, entries);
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

async function isFile(path: string) {
  return (await stat(path).catch(() => null))?.isFile();
}

// Only a dangling link (null) is evidence of a deleted member. Remember a
// manifest without an entry so we can explain why require searched further.
const invalidManifest = Symbol('invalid package.json');
type PackageTarget = string | null | { missingEntry: string } | typeof invalidManifest;
async function packageTarget(
  path: string,
  members: ReadonlyMap<string, Manifest>,
): Promise<PackageTarget | undefined> {
  const target = await realpath(path).catch(() => null);
  if (!target) {
    const entry = await lstat(path).catch(() => null);
    if (entry?.isSymbolicLink()) return null;
    return;
  }
  const known = members.get(target);
  const text = known ? null : reader(target)('package.json');
  const manifest = known ?? readManifest(() => text, 'package.json');
  if (text !== null && !manifest) return invalidManifest;
  const main = manifest?.['main'];
  const exports = manifest?.['exports'];
  if (
    (typeof main === 'string' && main) ||
    typeof exports === 'string' ||
    (typeof exports === 'object' && exports !== null)
  )
    return target;
  for (const file of ['index.js', 'index.json', 'index.node']) {
    if (await isFile(join(target, file))) return target;
  }
  if (manifest) return { missingEntry: target };
  if (await isFile(target)) return target;
}

function workspaceInstallations(
  checkout: string,
  candidates: ReadonlySet<string>,
  members: ReadonlyMap<string, Manifest>,
  entries: ReturnType<typeof directoryReader>,
) {
  const repositories = new Map<string, boolean>();
  const here = (target: string) => inCheckout(checkout, target, repositories);
  const scopes = new Set<string>();
  for (const name of candidates) if (name.startsWith('@')) scopes.add(name.split('/')[0]!);
  const cache = new Map<string, ReturnType<typeof readInstallation>>();

  async function readInstallation(dir: string) {
    const modules = join(dir, 'node_modules');
    const packages = new Map<string, { target: PackageTarget; local: boolean }>();
    const installed = entries(modules).filter(
      (entry) => candidates.has(entry) || scopes.has(entry),
    );
    if (!installed.length) return packages;
    // Resolve both levels before following a relative link behind a Windows junction.
    const directory = await realpath(modules).catch(() => null);
    if (!directory) return packages;
    const local = here(directory);
    const groups = await Promise.all(
      installed.map(async (entry) => {
        if (!scopes.has(entry)) return [{ name: entry, path: join(directory, entry), local }];
        const scope = await realpath(join(directory, entry)).catch(() => null);
        if (!scope) return [];
        const localScope = local && here(scope);
        return entries(scope)
          .map((child) => ({
            name: entry + '/' + child,
            path: join(scope, child),
            local: localScope,
          }))
          .filter(({ name }) => candidates.has(name));
      }),
    );
    const links = groups.flat();
    const targets = await Promise.all(links.map(({ path }) => packageTarget(path, members)));
    for (const [i, target] of targets.entries()) {
      const { name, local } = links[i]!;
      if (target !== undefined) packages.set(name, { target, local });
    }
    return packages;
  }

  function installedAt(dir: string) {
    let installation = cache.get(dir);
    if (!installation) {
      installation = readInstallation(dir);
      cache.set(dir, installation);
    }
    return installation;
  }

  async function firstPackage(from: string, name: string, member: boolean) {
    let missingEntry = false;
    for (let dir = from; ; dir = dirname(dir)) {
      const found = (await installedAt(dir)).get(name);
      if (found) {
        const { target, local } = found;
        // Node reports the parse error before trying an index or another installation.
        if (target === invalidManifest) return;
        if (typeof target === 'string')
          return member ? { dir, target, local, missingEntry } : undefined;
        // Only a broken link on this importer's path in this checkout counts.
        if (target === null) member = true;
        else if (here(target.missingEntry)) missingEntry = true;
        // An outer package can supply a subpath without an index. Only after
        // a local manifest did we come here looking just for the root entry.
        else if (!missingEntry)
          return member ? { dir, target: target.missingEntry, local, missingEntry } : undefined;
      }
      if (dir === dirname(dir) || (!member && dir === checkout)) return;
    }
  }

  return { installedAt, firstPackage, here };
}

function installAdvice(manager: ReturnType<typeof classifyPackageManager>) {
  if (typeof manager === 'string') return "install dependencies with the project's package manager";
  if (manager.pm === 'yarn1') return 'run "yarn install --check-files"';
  return `run "${manager.pm === 'yarn4' ? 'yarn' : manager.pm} install"`;
}

async function checkNode(
  repository: string,
  base: string,
  paths: readonly string[],
  entries: ReturnType<typeof directoryReader>,
) {
  const read = reader(join(repository, base));
  const root = readManifest(read, 'package.json');
  const folders = workspaceFolders(paths, read, root);
  if (typeof folders === 'string') return;
  const manifests = new Map<string, Manifest | null>([['.', root]]);
  const names = new Set<string>();
  for (const folder of folders) {
    // Node also searches node_modules on the way from a member to the root.
    for (let dir = posix.dirname(folder); !manifests.has(dir); dir = posix.dirname(dir))
      manifests.set(dir, readManifest(read, manifestPath(dir)));
    const manifest = readManifest(read, manifestPath(folder));
    manifests.set(folder, manifest);
    const name = manifest?.['name'];
    if (typeof name !== 'string') continue;
    names.add(name);
  }
  const checkout = realpathSync.native(repository);
  // npm and Yarn Classic link every member at the root. Other managers may
  // leave unrequested members unlinked even after a complete installation.
  const manager = classifyPackageManager(paths, read, root, folders);
  const rootAndMembers = ['.', ...folders];
  const linksAll = typeof manager !== 'string' && (manager.pm === 'npm' || manager.pm === 'yarn1');
  // Without any installation Node can inherit even undeclared members.
  const checkAll =
    linksAll ||
    !rootAndMembers.some((folder) => {
      try {
        const entry = lstatSync(join(checkout, base, folder, 'node_modules'), {
          throwIfNoEntry: false,
        });
        return entry?.isDirectory() || entry?.isSymbolicLink();
      } catch {
        return false;
      }
    });
  const candidates = new Set(names);
  const members = new Map<string, Manifest>();
  const importers = [...manifests].map(([folder, manifest]) => {
    if (manifest) members.set(join(checkout, base, folder), manifest);
    const declared = declarations(manifest);
    for (const name of declared.keys()) candidates.add(name);
    return { folder, declared };
  });
  const { installedAt, firstPackage, here } = workspaceInstallations(
    checkout,
    candidates,
    members,
    entries,
  );
  for (const { folder, declared } of importers) {
    const from = join(checkout, base, folder);
    const wanted = new Set(declared.keys());
    // Every path to an ancestor goes through the root. Check all names there once.
    if (folder === '.' && checkAll) for (const name of names) wanted.add(name);
    for (const name of (await installedAt(from)).keys()) if (names.has(name)) wanted.add(name);
    for (const name of wanted) {
      const source = declared.get(name);
      if (source === 'path') continue;
      const first = await firstPackage(from, name, names.has(name) || source === 'workspace');
      if (!first) continue;
      const { target, local, dir } = first;
      if (target === checkout || here(target)) continue;
      // A shared store is fine only through this checkout's own installation.
      if (local && !isInside(checkout, target) && target.split(sep).includes('node_modules'))
        continue;
      if (typeof manager === 'string' && usesPlugAndPlay(repository, base)) return;
      const found = relative(checkout, dir).split(sep).join('/') || '.';
      const problem = `Workspace package ${JSON.stringify(name)} in ${JSON.stringify(found)} resolves to folder ${JSON.stringify(basename(target))} outside this checkout.`;
      if (first.missingEntry)
        throw new CliRefusal(
          'workspace_outside_checkout',
          `${problem} The local package has no index.js, index.json or index.node. Build the package or set "main" in its package.json to the entry file.`,
        );
      const restore = names.has(name)
        ? ''
        : 'Restore the missing member or correct its dependency declaration. ';
      throw new CliRefusal(
        'workspace_outside_checkout',
        `${problem} ${restore}Give this worktree its own node_modules and ${installAdvice(manager)} in ${JSON.stringify(base)}.`,
      );
    }
  }
}
