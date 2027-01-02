// Only the installation of a named workspace member matters. A shared cache or a link
// to an ordinary dependency says nothing about which checkout the tests import.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { lstat, readlink, realpath, stat } from 'node:fs/promises';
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
  splitFlag,
  workspaceFolders,
  yarnNodeLinker,
  type Manifest,
} from './presets/javascript-project.ts';

// Only Git paths and fixed filenames from the preset. Walk each parent without following
// links. On Windows canonicalising the root and each manifest costs more than reading them.
export function reader(repository: string) {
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
      // Node follows a linked manifest, including its main and exports fields.
      const stat = file === 'package.json' ? statSync(full) : lstatSync(full);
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

function declarations(manifest: Manifest | null, checkout: string, from: string) {
  const declared = new Map<string, 'path' | 'local' | 'workspace' | 'optional' | 'other'>();
  const peers = manifest?.['peerDependenciesMeta'];
  for (const field of dependencyFields) {
    const deps = manifest?.[field];
    if (!isRecord(deps)) continue;
    for (const [name, version] of Object.entries(deps)) {
      const peer = field === 'peerDependencies' && isRecord(peers) && peers[name];
      if (isRecord(peer) && peer['optional'] === true) {
        if (!declared.has(name)) declared.set(name, 'optional');
        continue;
      }
      if (typeof version === 'string' && /^(?:file|link):/u.test(version)) {
        const location = version.slice(5);
        const path = resolve(from, location);
        if (/^~(?:[\\/]|$)/u.test(location) || (path !== checkout && !isInside(checkout, path)))
          declared.set(name, 'path');
        // A local path can name a package in a pinned submodule that Git
        // lists only as a directory, even outside the workspace patterns.
        else if (declared.get(name) !== 'path') declared.set(name, 'local');
      } else if (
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

// A linked worktree has a commondir file in its Git directory, even when
// the worktree belongs to a submodule. The pinned submodule itself has none.
export function inCheckout(root: string, target: string, cache = new Map<string, boolean>()) {
  if (!isInside(root, target)) return false;
  for (let folder = target; relative(root, folder) !== ''; folder = dirname(folder)) {
    let linked = cache.get(folder);
    if (linked === undefined) {
      const pointer = reader(folder)('.git');
      const gitdir = pointer && /^gitdir: (.+)/u.exec(pointer)?.[1];
      try {
        linked =
          !!gitdir &&
          lstatSync(resolve(folder, gitdir, 'commondir'), { throwIfNoEntry: false })?.isFile() ===
            true;
      } catch {
        linked = false;
      }
      cache.set(folder, linked);
    }
    if (linked) return false;
  }
  return true;
}

// Only leading manager options can move the test. An argument to the script
// itself (including one after --) has no bearing on workspace discovery.
function managerDirectory(repository: string, { tool, cwd = '.', args = [] }: TestCommandConfig) {
  if (tool !== 'npm' && tool !== 'pnpm') return;
  for (const [index, arg] of args.entries()) {
    if (arg === '--' || !arg.startsWith('-')) return;
    const [option, inline] = splitFlag(arg);
    if (tool === 'npm' ? option !== '--prefix' : option !== '--dir' && option !== '-C') continue;
    const value = inline ?? args[index + 1];
    if (!value) return;
    const path = resolve(repository, cwd, value);
    if (isInside(repository, path)) return relative(repository, path).split(sep).join('/');
    return;
  }
}

/** Inspect the installed names once per importer, without probing every possible pair. */
export async function checkWorkspaceSources(
  { repository, git }: GitRepository,
  commands: readonly TestCommandConfig[] = [],
): Promise<void> {
  const read = reader(repository);
  // A command can run in a member below the directory declaring the workspaces.
  const bases = new Set(['.']);
  for (const command of commands) {
    const start = managerDirectory(repository, command) ?? command.cwd ?? '.';
    for (let dir = start; !bases.has(dir); dir = posix.dirname(dir)) bases.add(dir);
  }
  const node = [...bases].filter(
    (base) =>
      readManifest(read, manifestPath(base))?.['workspaces'] ||
      read(posix.join(base, 'pnpm-workspace.yaml')) !== null,
  );
  if (!node.length) return;
  let paths: string[];
  try {
    paths = indexedEntries(repository, git).map((entry) => entry.path);
  } catch {
    return;
  }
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

// Keep the reason that require searched further so the advice can distinguish
// a moved member, a missing build directory and a missing root entry.
const invalidManifest = Symbol('invalid package.json');
type PackageTarget =
  string | { dangling: string | null } | { missingEntry: string } | typeof invalidManifest;
async function packageTarget(
  path: string,
  members: ReadonlyMap<string, Manifest>,
): Promise<PackageTarget | undefined> {
  const target = await realpath(path).catch(() => null);
  if (!target) {
    const entry = await lstat(path).catch(() => null);
    if (entry?.isSymbolicLink()) {
      const link = await readlink(path).catch(() => null);
      return { dangling: link && resolve(dirname(path), link) };
    }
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

  // A link below the member's source folder can point at build output.
  // A link to the missing source folder itself needs a different remedy.
  function buildOutput(path: string, name: string) {
    for (let dir = dirname(path); isInside(checkout, dir); dir = dirname(dir))
      if (members.get(dir)?.['name'] === name) return true;
    return false;
  }

  async function firstPackage(from: string, name: string, member: boolean) {
    let missingEntry = false;
    let missingBuild = false;
    for (let dir = from; ; dir = dirname(dir)) {
      const found = (await installedAt(dir)).get(name);
      if (found) {
        const { target, local } = found;
        // Node reports the parse error before trying an index or another installation.
        if (target === invalidManifest) return;
        if (typeof target === 'string')
          return member ? { dir, target, local, missingEntry, missingBuild } : undefined;
        if ('dangling' in target) {
          member = true;
          if (local && target.dangling && buildOutput(target.dangling, name)) missingBuild = true;
        } else if (here(target.missingEntry)) missingEntry = true;
        // An outer package can supply a subpath without an index. Only after
        // a local manifest did we come here looking just for the root entry.
        else if (!missingEntry)
          return member
            ? { dir, target: target.missingEntry, local, missingEntry, missingBuild }
            : undefined;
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

// A plain registry package above the checkout can share a member's name.
// A link to source or an enclosing Git installation still matters.
function outsideGit(dir: string) {
  for (let folder = dir; ; folder = dirname(folder)) {
    if (existsSync(join(folder, '.git'))) return false;
    if (folder === dirname(folder)) return true;
  }
}

async function checkNode(
  repository: string,
  base: string,
  paths: readonly string[],
  entries: ReturnType<typeof directoryReader>,
) {
  const read = reader(join(repository, base));
  const root = readManifest(read, 'package.json');
  const folders = workspaceFolders(paths, read, root, 'installation');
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
  const requested = new Set<string>();
  const optionalPeers = new Set<string>();
  const members = new Map<string, Manifest>();
  const importers = [...manifests].map(([folder, manifest]) => {
    const from = join(checkout, base, folder);
    if (manifest) members.set(from, manifest);
    const declared = declarations(manifest, checkout, from);
    for (const [name, source] of declared) {
      candidates.add(name);
      if (source === 'optional') optionalPeers.add(name);
      else if (source !== 'path') requested.add(name);
    }
    return { folder, from, declared };
  });
  const { installedAt, firstPackage, here } = workspaceInstallations(
    checkout,
    candidates,
    members,
    entries,
  );
  for (const { folder, from, declared } of importers) {
    const wanted = new Set(declared.keys());
    // Every path to an ancestor goes through the root. Check all names there once.
    if (folder === '.' && checkAll) for (const name of names) wanted.add(name);
    for (const name of (await installedAt(from)).keys()) if (names.has(name)) wanted.add(name);
    for (const name of wanted) {
      const source = declared.get(name);
      if (source === 'path') continue;
      const member = names.has(name) || source === 'local';
      const first = await firstPackage(from, name, member || source === 'workspace');
      if (!first) continue;
      const { target, local, dir } = first;
      if (target === checkout || here(target)) continue;
      // Only an explicit pattern outside the checkout can select a sibling.
      if (!isInside(checkout, target)) {
        const path = relative(join(checkout, base), target).split(sep).join('/');
        if (path.startsWith('../')) {
          const selected = workspaceFolders([manifestPath(path)], read, root, 'external');
          if (Array.isArray(selected) && selected.length) continue;
        }
      }
      // An unrequested app need not expose a root entry. An optional peer
      // need not be installed at all. Still inspect links installed here.
      if (first.missingEntry && !requested.has(name)) continue;
      let namesake = false;
      if (isInside(dir, checkout)) {
        if (source === 'optional' || (optionalPeers.has(name) && !requested.has(name))) continue;
        if ((first.missingEntry || !requested.has(name)) && outsideGit(dir)) {
          if (relative(join(dir, 'node_modules', name), target) === '') continue;
          namesake =
            isInside(join(dir, 'node_modules', '.pnpm'), target) &&
            /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name);
        }
      }
      // pnpm's global store can hold registry packages and injected members.
      // A different checkout's node_modules/.pnpm belongs to its installation.
      if (
        local &&
        !isInside(checkout, target) &&
        target.split(sep).includes('node_modules') &&
        !target.includes(sep + join('node_modules', '.pnpm') + sep)
      )
        continue;
      if (typeof manager === 'string' && usesPlugAndPlay(repository, base)) return;
      const found = relative(checkout, dir).split(sep).join('/') || '.';
      const problem = `Workspace package ${JSON.stringify(name)} in ${JSON.stringify(found)} resolves to folder ${JSON.stringify(basename(target))} outside this checkout.`;
      if (first.missingBuild)
        throw new CliRefusal(
          'workspace_outside_checkout',
          `${problem} The package is not built in this folder. Please run the project's build first, then run Temrax again.`,
        );
      if (namesake)
        throw new CliRefusal(
          'workspace_outside_checkout',
          `${problem} If you no longer need the package of the same name in ${JSON.stringify(found)}, run "pnpm remove ${name}" there, then run Temrax again.`,
        );
      if (first.missingEntry)
        throw new CliRefusal(
          'workspace_outside_checkout',
          `${problem} The local package has no index.js, index.json or index.node. Build the package or set "main" in its package.json to the entry file.`,
        );
      const restore = member
        ? ''
        : 'Restore the missing member or correct its dependency declaration. ';
      throw new CliRefusal(
        'workspace_outside_checkout',
        `${problem} ${restore}Give this worktree its own node_modules and ${installAdvice(manager)} in ${JSON.stringify(base)}.`,
      );
    }
  }
}
