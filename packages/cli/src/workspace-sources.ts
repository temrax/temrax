// Only the installation of a named workspace member matters. A shared cache or a link
// to an ordinary dependency says nothing about which checkout the tests import.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';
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

function explicitPath(manifest: Manifest | null, name: string) {
  return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(
    (field) => {
      const deps = manifest?.[field];
      const value = isRecord(deps) ? deps[name] : undefined;
      return typeof value === 'string' && /^(?:file|link):/u.test(value);
    },
  );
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
      `Composer in ${JSON.stringify(folder)} uses ${JSON.stringify(vendor)} outside this checkout. Give this worktree its own vendor folder and run "composer install" in ${JSON.stringify(folder)}.`,
    );
}

/** Inspect the installed names once per importer, without probing every possible pair. */
export async function checkWorkspaceSources(
  { repository, git }: GitRepository,
  commands: readonly TestCommandConfig[] = [],
): Promise<void> {
  for (const { tool, cwd } of commands) if (tool === 'php') checkComposer(repository, cwd ?? '.');
  const read = reader(repository);
  const root = readManifest(read, 'package.json');
  if (!root?.['workspaces'] && read('pnpm-workspace.yaml') === null) return;
  let paths: string[];
  try {
    paths = indexedEntries(repository, git).map((entry) => entry.path);
  } catch {
    return;
  }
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
  for (const [folder, manifest] of manifests) {
    const modules = join(repository, folder, 'node_modules');
    const installed = entries(modules).flatMap((entry) =>
      scopes.has(entry)
        ? entries(join(modules, entry)).map((child) => entry + '/' + child)
        : [entry],
    );
    const members = installed.filter((name) => names.has(name) && !explicitPath(manifest, name));
    if (!members.length) continue;
    const links = await Promise.all(
      members.map(async (name) => ({
        name,
        target: await realpath(join(modules, name)).catch(() => null),
      })),
    );
    for (const { name, target } of links) {
      if (!target || target === checkout || isInside(checkout, target)) continue;
      const manager = classifyPackageManager(paths, read, root, folders);
      if (typeof manager === 'string') return;
      const tool = manager.pm.startsWith('yarn') ? 'yarn' : manager.pm;
      throw new CliRefusal(
        'workspace_outside_checkout',
        `Workspace package ${JSON.stringify(name)} in ${JSON.stringify(folder)} resolves to ${JSON.stringify(target)} outside this checkout. Give this worktree its own node_modules and run "${tool} install" at its root.`,
      );
    }
  }
}
