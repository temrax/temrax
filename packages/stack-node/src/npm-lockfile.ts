// npm's version 3 lockfile indexes packages by their installation paths. A declaration
// belongs to the importer even when npm put its package in an ancestor's node_modules.
import { posix } from 'node:path';
import { decodeJsonText, readVersionToken } from '@temrax/schema/json-text';
import {
  dependencyKinds,
  integrity,
  maximumBytes,
  type LockfileGap,
  type LockfileRead,
} from './lockfile.ts';

type Entry = Readonly<Record<string, unknown>>;
type Packages = ReadonlyMap<string, Entry>;

class Gap extends Error {
  readonly gap: LockfileGap;

  constructor(gap: LockfileGap) {
    super(gap);
    this.gap = gap;
  }
}

function record(value: unknown): value is Entry {
  // The JSON reader represents numeric tokens as decimal objects.
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  );
}

function projectPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value
      .split('/')
      .every((part) => part !== '' && !/[. ]$/u.test(part) && !/[\x00-\x1f\\:*?"<>|]/u.test(part))
  );
}

function packagesOf(bytes: Uint8Array): Packages {
  if (bytes.length > maximumBytes) throw new Gap('unreadable');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Gap('unreadable');
  }
  const document = decodeJsonText(
    text,
    maximumBytes,
    (code) => new Gap(code === 'invalid_document' ? 'duplicate' : 'syntax'),
  );
  readVersionToken(document, 'lockfileVersion', [3], () => new Gap('version'));
  if (!record(document) || !record(document.packages)) throw new Gap('missing_entry');
  const packages = new Map<string, Entry>();
  const paths = new Set<string>();
  for (const [path, entry] of Object.entries(document.packages)) {
    if (!record(entry)) throw new Gap('syntax');
    if (entry.link !== undefined) {
      if (entry.link !== true || !projectPath(entry.resolved)) throw new Gap('invalid_link');
      if (!Object.hasOwn(document.packages, entry.resolved)) throw new Gap('missing_entry');
    }
    if (path !== '' && !projectPath(path)) throw new Gap('invalid_link');
    const folded = path.normalize('NFC').toLowerCase();
    if (paths.has(folded)) throw new Gap('duplicate');
    paths.add(folded);
    packages.set(path, entry);
  }
  return packages;
}

/** First package on Node's search path, including a workspace's hoisted dependency. */
export function npmLocation(
  paths: ReadonlySet<string> | Packages,
  importer: string,
  name: string,
): string | null {
  for (let folder = importer; ; folder = posix.dirname(folder)) {
    const path = posix.join(folder, 'node_modules', name);
    if (paths.has(path)) return path;
    if (folder === '.') return null;
  }
}

const registryVersion =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function registryPackage(entry: Entry, name: string) {
  if (entry.link !== undefined) throw new Gap('invalid_link');
  const { version, resolved, integrity: sri } = entry;
  if (typeof version !== 'string' || !registryVersion.test(version))
    throw new Gap('invalid_version');
  if (typeof sri !== 'string' || !integrity.test(sri)) throw new Gap('invalid_integrity');
  if (
    (entry.name !== undefined && entry.name !== name) ||
    typeof resolved !== 'string' ||
    !/^https?:\/\/[^\s/\\@]+\/[^\s\\]+$/u.test(resolved) ||
    !URL.canParse(resolved)
  )
    throw new Gap('invalid_resolution');
  return { version, integrity: sri };
}

function declaration(entry: Entry, name: string): string | null {
  let declared: string | null = null;
  for (const kind of dependencyKinds) {
    const dependencies = entry[kind];
    if (dependencies === undefined) continue;
    if (!record(dependencies)) throw new Gap('syntax');
    if (!Object.hasOwn(dependencies, name)) continue;
    if (declared !== null) throw new Gap('duplicate');
    const specifier = dependencies[name];
    if (typeof specifier !== 'string' || !specifier.trim() || /[:/\\]/u.test(specifier))
      throw new Gap('invalid_resolution');
    declared = specifier;
  }
  return declared;
}

/** Project declarations and registry resolutions, projected onto the same identity as pnpm. */
export function readNpmLockfile(
  bytes: Uint8Array,
  folders: readonly string[],
  tools: readonly string[],
): LockfileRead {
  try {
    const entries = packagesOf(bytes);
    const importers = new Map<string, Map<string, string>>();
    const packages = new Map<string, string>();
    const npmGaps = new Map<string, LockfileGap>();
    for (const importer of ['.', ...folders]) {
      const entry = entries.get(importer === '.' ? '' : importer);
      if (entry === undefined) throw new Gap('missing_entry');
      if (entry.link !== undefined) throw new Gap('invalid_link');
      const declared = new Map<string, string>();
      for (const name of tools) {
        // Structure and importer failures still reject the whole lockfile. A tool can
        // fail resolution without invalidating unrelated tools in the same project.
        if (npmGaps.has(name)) continue;
        try {
          const specifier = declaration(entry, name);
          if (specifier === null) continue;
          const path = npmLocation(entries, importer, name);
          if (path === null) throw new Gap('missing_entry');
          const tool = registryPackage(entries.get(path)!, name);
          // A missing member-local entry must not silently supply a different pinned compiler.
          if (registryVersion.test(specifier) && specifier !== tool.version)
            throw new Gap('invalid_version');
          const key = `${name}@${tool.version}`;
          if (packages.has(key) && packages.get(key) !== tool.integrity) throw new Gap('duplicate');
          packages.set(key, tool.integrity);
          declared.set(name, tool.version);
        } catch (error) {
          if (!(error instanceof Gap) || error.gap === 'syntax') throw error;
          npmGaps.set(name, error.gap);
        }
      }
      importers.set(importer, declared);
    }
    return {
      outcome: 'read',
      lockfile: { importers, packages, npmPaths: new Set(entries.keys()), npmGaps },
    };
  } catch (error) {
    if (!(error instanceof Gap)) throw error;
    return { outcome: 'unknown', gap: error.gap, line: null, file: 'package-lock.json' };
  }
}

/** npm's hidden lockfile omits the root importer. Compare the actual package at the planned path. */
export function npmInstallation(bytes: Uint8Array) {
  const entries = packagesOf(bytes);
  return (
    identity: { importer: string; package: string; version: string; integrity: string },
    path: string,
  ) => {
    if (npmLocation(entries, identity.importer, identity.package) !== path) return false;
    const installed = registryPackage(entries.get(path)!, identity.package);
    return installed.version === identity.version && installed.integrity === identity.integrity;
  };
}
