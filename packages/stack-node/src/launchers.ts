// Project tools by identity (row M7.6n; `docs/design/stack-node.md`, "Project tools by identity"):
// the compiler, Prettier and ESLint are the project's tools, not this adapter's dependencies
// (record 0004's consequence, record 0001 decisions 6 and 7). A plan names each one by its identity
// read from the lockfile as data, so planning needs no installed `node_modules` and starts nothing;
// only the run binds the tool to the launcher it installed, after checking that the installed
// package is the one the plan names.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { findPackageBin } from '@temrax/core/project-files';
import { readLockfile, type Lockfile, type LockfileRead } from './lockfile.ts';

/** The project tools the fixed steps run: the package and its launcher's `bin` name. */
export const projectTools = Object.freeze({
  compiler: { package: 'typescript', bin: 'tsc' },
  format: { package: 'prettier', bin: 'prettier' },
  lint: { package: 'eslint', bin: 'eslint' },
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

/** Reads `pnpm-lock.yaml` of the checkout at `root`; a missing file is `unknown`, never empty. */
export function projectLockfile(root: string): LockfileRead {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(join(root, 'pnpm-lock.yaml')));
  } catch {
    return { outcome: 'unknown', gap: 'unreadable', line: null };
  }
  return readLockfile(bytes);
}

/** How a planned tool bound to an installed launcher, or why it did not. */
export type LauncherOutcome =
  | 'bound'
  /** No installed package of that name is found from the importer's folder. */
  | 'missing'
  /** The installed package has another version than the plan's identity. */
  | 'version_mismatch'
  /** pnpm recorded another integrity for the installed package than the plan's identity. */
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

/** The installed manifest of `name` from `folder`, when it lacks the launcher `bin`. */
function lacksBin(root: string, folder: string | undefined, name: string, bin: string): boolean {
  try {
    const from = folder === undefined ? root : join(root, ...folder.split('/'));
    const manifest: unknown = JSON.parse(
      readFileSync(
        createRequire(join(from, 'package.json')).resolve(`${name}/package.json`),
        'utf8',
      ),
    );
    if (typeof manifest !== 'object' || manifest === null) return false;
    const record = manifest as Record<string, unknown>;
    const bins = record['bin'];
    return (
      record['name'] === name &&
      !(typeof bins === 'string' && name === bin) &&
      !(
        typeof bins === 'object' &&
        bins !== null &&
        typeof (bins as Record<string, unknown>)[bin] === 'string'
      )
    );
  } catch {
    return false;
  }
}

/**
 * Binds each planned step tool to the launcher installed in the checkout at `root`, after its
 * install: the tool's identity is read again from the checkout's lockfile; the package is resolved
 * from the importer's folder with Node's resolver (manifest and launcher really inside the checkout,
 * the launcher a regular file); the installed manifest's name, version and `bin` entry and the
 * integrity pnpm recorded in `node_modules/.pnpm/lock.yaml` must equal the identity. Every other
 * case names its reason and binds nothing.
 */
export function bindLaunchers(root: string, tools: readonly string[]): LauncherBinding[] {
  const lockfile = projectLockfile(root);
  const named = lockfile.outcome === 'read' ? identities(lockfile.lockfile) : new Map();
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
    const folder = identity.importer === '.' ? undefined : identity.importer;
    const found = findPackageBin(root, identity.package, identity.bin, {
      carried: false,
      ...(folder === undefined ? {} : { folder }),
    });
    if (found.outcome === 'absent') return unbound('missing');
    if (found.outcome !== 'found')
      return unbound(
        lacksBin(root, folder, identity.package, identity.bin) ? 'bin_mismatch' : 'unreadable',
      );
    if (found.version !== baseVersion(identity.version)) return unbound('version_mismatch');
    installed ??= (() => {
      try {
        return readLockfile(
          new Uint8Array(readFileSync(join(root, 'node_modules', '.pnpm', 'lock.yaml'))),
        );
      } catch {
        return { outcome: 'unknown', gap: 'unreadable', line: null } as const;
      }
    })();
    if (installed.outcome !== 'read') return unbound('unreadable');
    const recorded = installed.lockfile.packages.get(
      `${identity.package}@${baseVersion(identity.version)}`,
    );
    if (recorded !== identity.integrity) return unbound('integrity_mismatch');
    const base = folder === undefined ? root : join(root, ...folder.split('/'));
    return {
      tool,
      identity,
      outcome: 'bound',
      launcher: join(base, ...found.launcher.split('/')),
    };
  });
}
