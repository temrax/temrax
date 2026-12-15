// Project tools by identity (row M7.6n; `docs/design/stack-node.md`, "Project tools by identity"):
// the compiler, Prettier and ESLint are the project's tools, not this adapter's dependencies
// (record 0004's consequence, record 0001 decisions 6 and 7). A plan names each one by its identity
// read from the lockfile as data, so planning needs no installed `node_modules` and starts nothing;
// only the run binds the tool to the launcher it installed, after checking that the installed
// package is the one the plan names.
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import { findPackageBin } from '@temrax/core/project-files';
import { readWorkspaces } from '@temrax/core/workspaces';
import { maximumBytes, readLockfile, type Lockfile, type LockfileRead } from './lockfile.ts';
import { npmInstallation, npmLocation, readNpmLockfile } from './npm-lockfile.ts';

/** The project tools of checks and tests, identified by package and bin name. */
export const projectTools = Object.freeze({
  compiler: { package: 'typescript', bin: 'tsc' },
  format: { package: 'prettier', bin: 'prettier' },
  lint: { package: 'eslint', bin: 'eslint' },
  vitest: { package: 'vitest', bin: 'vitest' },
  playwright: { package: '@playwright/test', bin: 'playwright' },
} as const);

/** A project tool as the lockfile names it. */
export interface LauncherIdentity {
  /** The importer that declares the package: `.` or a workspace folder. */
  readonly importer: string;
  readonly package: string;
  /** The version as the importer's entry writes it, peers included (`9.39.1(jiti@2.6.1)`). */
  readonly version: string;
  /** The integrity of the package's entry (an SRI string). */
  readonly integrity: string;
  readonly bin: string;
}

export type IdentityRead =
  | { readonly outcome: 'found'; readonly identity: LauncherIdentity; readonly tool: string }
  /** The importer does not declare the package. */
  | { readonly outcome: 'undeclared' }
  /** The declaration or the package's entry is not one a tool's identity can be read from. */
  | { readonly outcome: 'unknown' };

/** A registry version, with the peers pnpm writes after it. */
const registryVersion =
  /^((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(\(.+\))?$/u;

/** The version without the peers: the one the package's manifest names. */
export function baseVersion(version: string): string | null {
  return registryVersion.exec(version)?.[1] ?? null;
}

/**
 * The step tool of an identity: `pkg-` and the first 48 hex digits of the SHA-256 over the identity,
 * a name the step's identifier grammar carries. The tool is part of the step identity, so a changed
 * version or integrity changes the step.
 */
export function launcherTool(identity: LauncherIdentity): string {
  const fields = [
    'temrax-launcher-1',
    identity.importer,
    identity.package,
    identity.version,
    identity.integrity,
    identity.bin,
  ];
  return `pkg-${createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex').slice(0, 48)}`;
}

/** The identity of `tool` as `importer` declares it in the lockfile. */
export function launcherIdentity(
  lockfile: Lockfile,
  importer: string,
  tool: { readonly package: string; readonly bin: string },
): IdentityRead {
  if (lockfile.npmGaps?.has(tool.package)) return { outcome: 'unknown' };
  const version = lockfile.importers.get(importer)?.get(tool.package);
  if (version === undefined) return { outcome: 'undeclared' };
  // Only a registry version names a package of the `packages` section: an alias, a link, a file or
  // a workspace version is no tool this adapter can name.
  const base = baseVersion(version);
  if (base === null) return { outcome: 'unknown' };
  const integrity = lockfile.packages.get(`${tool.package}@${base}`);
  if (integrity === undefined || integrity === null) return { outcome: 'unknown' };
  const identity: LauncherIdentity = {
    importer,
    package: tool.package,
    version,
    integrity,
    bin: tool.bin,
  };
  return { outcome: 'found', identity, tool: launcherTool(identity) };
}

const npmLock = 'package-lock.json';
const pnpmLock = 'pnpm-lock.yaml';

function lockBytes(path: string): Uint8Array {
  if (!lstatSync(path).isFile()) throw new Error('unreadable lockfile');
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const entry = fstatSync(descriptor);
    if (!entry.isFile() || entry.size > maximumBytes) throw new Error('unreadable lockfile');
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Read one root lockfile. Check every member, including those without a static step. */
export function projectLockfile(root: string, folders?: readonly string[]): LockfileRead {
  let file = pnpmLock;
  let bytes: Uint8Array;
  try {
    const present = (path: string) =>
      lstatSync(join(root, path), { throwIfNoEntry: false }) !== undefined;
    if (folders === undefined) {
      const workspace = readWorkspaces(root);
      if (workspace.outcome === 'unknown' && present('package.json'))
        return { outcome: 'unknown', gap: 'unreadable', line: null };
      folders = workspace.outcome === 'found' ? workspace.members : [];
    }
    const npm = present(npmLock);
    const pnpm = present(pnpmLock);
    if (npm) file = npmLock;
    const hasNpm = npm || folders.some((folder) => present(posix.join(folder, npmLock)));
    const hasPnpm = pnpm || folders.some((folder) => present(posix.join(folder, pnpmLock)));
    if (npm && present('npm-shrinkwrap.json'))
      return {
        outcome: 'unknown',
        gap: 'mixed_lockfiles',
        line: null,
        file: 'npm-shrinkwrap.json',
      };
    if ((hasNpm && hasPnpm) || (npm && present('pnpm-workspace.yaml')))
      return { outcome: 'unknown', gap: 'mixed_lockfiles', line: null, file: npmLock };
    bytes = lockBytes(join(root, file));
  } catch {
    return {
      outcome: 'unknown',
      gap: 'unreadable',
      line: null,
      ...(file === npmLock ? { file } : {}),
    };
  }
  return file === npmLock
    ? readNpmLockfile(
        bytes,
        folders,
        Object.values(projectTools).map((tool) => tool.package),
      )
    : readLockfile(bytes);
}

/** How a planned tool bound to an installed launcher, or why it did not. */
export type LauncherOutcome =
  | 'bound'
  /** No installed package of that name is found from the importer's folder. */
  | 'missing'
  /** The installed package has another version than the plan's identity. */
  | 'version_mismatch'
  /** The install record disagrees with the planned package. */
  | 'integrity_mismatch'
  /** The installed package has no launcher of the identity's `bin` name. */
  | 'bin_mismatch'
  /** The tool names no identity of the checkout's lockfile, or something on the way is unreadable. */
  | 'unreadable';

export interface LauncherBinding {
  readonly tool: string;
  readonly identity: LauncherIdentity | null;
  readonly outcome: LauncherOutcome;
  /** The launcher's absolute path, for `bound`. */
  readonly launcher: string | null;
}

/** Every identity the lockfile gives the project tools, by step tool name. */
function identities(lockfile: Lockfile): Map<string, LauncherIdentity> {
  const found = new Map<string, LauncherIdentity>();
  for (const importer of lockfile.importers.keys())
    for (const tool of Object.values(projectTools)) {
      const read = launcherIdentity(lockfile, importer, tool);
      if (read.outcome === 'found') found.set(read.tool, read.identity);
    }
  return found;
}

/** The installed manifest of `name` that Node's resolver finds from `folder`, or `null`. */
function installedManifest(
  root: string,
  folder: string | undefined,
  name: string,
): Record<string, unknown> | null {
  try {
    const from = folder === undefined ? root : join(root, ...folder.split('/'));
    const manifest: unknown = JSON.parse(
      readFileSync(
        createRequire(join(from, 'package.json')).resolve(`${name}/package.json`),
        'utf8',
      ),
    );
    return typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether the manifest of `name` names the launcher `bin` as npm names commands: an entry of that
 * name in a `bin` object, or a `bin` string, which names the command after the package (its name
 * without the scope). A `bin` string of TypeScript names the command `typescript`, never `tsc`.
 */
function namesBin(manifest: Readonly<Record<string, unknown>>, name: string, bin: string): boolean {
  const bins = manifest['bin'];
  if (typeof bins === 'string') return name.replace(/^@[^/]+\//u, '') === bin;
  return (
    typeof bins === 'object' &&
    bins !== null &&
    !Array.isArray(bins) &&
    typeof (bins as Record<string, unknown>)[bin] === 'string'
  );
}

/** For a hoisted npm package the importer must resolve to precisely the planned manifest. */
function npmManifestMatches(root: string, identity: LauncherIdentity, location: string): boolean {
  try {
    const from = join(root, identity.importer, 'package.json');
    const resolved = createRequire(from).resolve(`${identity.package}/package.json`);
    return resolved === join(realpathSync(root), location, 'package.json');
  } catch {
    return false;
  }
}

/** Bind only the planned manifest, launcher and install record. Both package managers
 * record the version and integrity. npm uses paths where pnpm uses importer declarations. */
export function bindLaunchers(root: string, tools: readonly string[]): LauncherBinding[] {
  const lockfile = projectLockfile(root);
  const named =
    lockfile.outcome === 'read'
      ? identities(lockfile.lockfile)
      : new Map<string, LauncherIdentity>();
  const paths = lockfile.outcome === 'read' ? lockfile.lockfile.npmPaths : undefined;
  let npm: ReturnType<typeof npmInstallation> | undefined;
  let installed: LockfileRead | null = null;
  return [...new Set(tools)].sort().map((tool) => {
    const identity = named.get(tool) ?? null;
    const unbound = (outcome: LauncherOutcome): LauncherBinding => ({
      tool,
      identity,
      outcome,
      launcher: null,
    });
    if (identity === null) return unbound('unreadable');
    const location = paths && npmLocation(paths, identity.importer, identity.package);
    if (location === null) return unbound('unreadable');
    // Strip the entire package name, including the scope, before finding the install root.
    const parent =
      location === undefined
        ? identity.importer
        : posix.dirname(location.slice(0, -identity.package.length - 1));
    const folder = parent === '.' ? undefined : parent;
    const found = findPackageBin(root, identity.package, identity.bin, {
      carried: false,
      ...(folder === undefined ? {} : { folder }),
    });
    if (found.outcome === 'absent') return unbound('missing');
    if (location !== undefined && !npmManifestMatches(root, identity, location))
      return unbound('unreadable');
    const manifest = installedManifest(root, folder, identity.package);
    // The launcher must be the one npm names by the identity's `bin` (review round 1): a `bin`
    // string names the command after the package, whatever launcher it points to.
    if (manifest === null || manifest['name'] !== identity.package) return unbound('unreadable');
    if (!namesBin(manifest, identity.package, identity.bin)) return unbound('bin_mismatch');
    if (found.outcome !== 'found') return unbound('unreadable');
    if (found.version !== baseVersion(identity.version)) return unbound('version_mismatch');
    if (location !== undefined) {
      try {
        npm ??= installedNpmPackages(root);
        if (!npm(identity, location)) return unbound('integrity_mismatch');
      } catch {
        return unbound('unreadable');
      }
    } else {
      installed ??= installedPnpmLockfile(root);
      if (installed.outcome !== 'read') return unbound('unreadable');
      // pnpm's record of what it installed for this importer (review round 1): the same version, so
      // the package entry read next is the one this importer installed, and its integrity.
      if (
        installed.lockfile.importers.get(identity.importer)?.get(identity.package) !==
        identity.version
      )
        return unbound('integrity_mismatch');
      const recorded = installed.lockfile.packages.get(
        `${identity.package}@${baseVersion(identity.version)}`,
      );
      if (recorded !== identity.integrity) return unbound('integrity_mismatch');
    }
    const base = folder === undefined ? root : join(root, ...folder.split('/'));
    return {
      tool,
      identity,
      outcome: 'bound',
      launcher: join(base, ...found.launcher.split('/')),
    };
  });
}

function installedNpmPackages(root: string) {
  const modules = join(root, 'node_modules');
  if (!lstatSync(modules).isDirectory()) throw new Error('unreadable installation');
  return npmInstallation(lockBytes(join(modules, '.package-lock.json')));
}

function installedPnpmLockfile(root: string): LockfileRead {
  try {
    return readLockfile(readFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml')));
  } catch {
    return { outcome: 'unknown', gap: 'unreadable', line: null };
  }
}
