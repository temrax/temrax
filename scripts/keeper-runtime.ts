// The explicit setup step of the Windows keeper's runtime (record 0017, amendment of 2026-12-06).
// It puts the pinned CPython embeddable runtime into the platform package of this checkout,
// `packages/keeper-win32-x64/runtime`, where a pin clone, a contributor's checkout and CI find it.
// It is the only code that downloads the runtime: the release's pack step (scripts/release.ts)
// calls `install` for the platform package it packs; no job path does. The pins are the supervisor's
// (`packages/supervisor/src/windows/runtime-pin.ts`), never the platform package's.
//
//   node scripts/keeper-runtime.ts install [--cache <folder>]
//
// Idempotent: a runtime folder that holds exactly the pinned files is left as it is. A folder that
// differs is refused with the files that differ, never repaired behind the caller's back. A new
// runtime comes from the archive in `--cache` when its digest is the pinned one, or else from
// python.org (and is then kept in `--cache`); a cached archive with another digest is refused,
// never replaced. The archive is read in this process, its entries checked against the pinned names
// and digests, written into a temporary sibling folder and published by renaming that folder.
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { KEEPER_RUNTIME } from '../packages/supervisor/src/windows/runtime-pin.ts';
import type { PinnedFile, RuntimePin } from '../packages/supervisor/src/windows/runtime-pin.ts';

/** The runtime folder of this checkout's platform package. */
export const RUNTIME_FOLDER = fileURLToPath(
  new URL('../packages/keeper-win32-x64/runtime', import.meta.url),
);

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const SIGNATURES = { end: 0x06054b50, central: 0x02014b50, local: 0x04034b50 } as const;
// A runtime file is a plain name in one folder: no separator, no leading dot.
const plainName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u;

/**
 * The entries of a ZIP archive in memory, by name. Only what the embeddable distribution uses is
 * read: one folder of plain names, each stored or deflated, without encryption or ZIP64. Anything
 * else, a duplicate name or a size that does not match refuses `archive-unreadable`.
 */
export function readZip(bytes: Buffer): Map<string, Buffer> {
  try {
    let end = -1;
    const lowest = Math.max(0, bytes.length - 22 - 0xffff);
    for (let at = bytes.length - 22; at >= lowest; at--)
      if (bytes.readUInt32LE(at) === SIGNATURES.end) {
        end = at;
        break;
      }
    if (end < 0) throw new Error('no end record');
    const count = bytes.readUInt16LE(end + 10);
    let offset = bytes.readUInt32LE(end + 16);
    if (offset + bytes.readUInt32LE(end + 12) > end) throw new Error('directory outside');
    const entries = new Map<string, Buffer>();
    for (let index = 0; index < count; index++) {
      if (bytes.readUInt32LE(offset) !== SIGNATURES.central) throw new Error('directory entry');
      const flags = bytes.readUInt16LE(offset + 8);
      const method = bytes.readUInt16LE(offset + 10);
      const compressed = bytes.readUInt32LE(offset + 20);
      const size = bytes.readUInt32LE(offset + 24);
      const nameLength = bytes.readUInt16LE(offset + 28);
      const local = bytes.readUInt32LE(offset + 42);
      const name = bytes.toString('latin1', offset + 46, offset + 46 + nameLength);
      offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
      if (offset > end) throw new Error('directory entry');
      if (flags & 1 || !plainName.test(name) || entries.has(name)) throw new Error('entry');
      if (bytes.readUInt32LE(local) !== SIGNATURES.local) throw new Error('local header');
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      if (start + compressed > bytes.length) throw new Error('data outside');
      const data = bytes.subarray(start, start + compressed);
      const content =
        method === 0 ? Buffer.from(data) : method === 8 ? inflateRawSync(data) : undefined;
      if (content === undefined || content.length !== size) throw new Error('content');
      entries.set(name, content);
    }
    return entries;
  } catch {
    throw new Error('archive-unreadable');
  }
}

/**
 * What keeps `folder` from holding exactly the pinned files: one line per missing, unexpected,
 * changed or irregular entry (a link or a folder is irregular). Empty when it matches.
 */
export function runtimeProblems(folder: string, files: readonly PinnedFile[]): string[] {
  const pinned = new Map(files.map((file) => [file.name, file]));
  const problems: string[] = [];
  const present = new Set<string>();
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    present.add(entry.name);
    const expected = pinned.get(entry.name);
    if (expected === undefined) problems.push('unexpected ' + entry.name);
    else if (!lstatSync(join(folder, entry.name)).isFile())
      problems.push('irregular ' + entry.name);
    else {
      const bytes = readFileSync(join(folder, entry.name));
      if (bytes.length !== expected.size || sha256(bytes) !== expected.sha256)
        problems.push('changed ' + entry.name);
    }
  }
  for (const name of pinned.keys()) if (!present.has(name)) problems.push('missing ' + name);
  return problems.sort();
}

/** Fetches a URL's bytes; replaced in tests, which never use the network. */
export type Fetcher = (url: string) => Promise<Buffer>;

const DOWNLOAD_RETRIES = 2;
const DOWNLOAD_RETRY_MS = 1_000;

export async function download(
  url: string,
  timeoutMs = 300_000,
  retryDelayMs = DOWNLOAD_RETRY_MS,
): Promise<Buffer> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt >= DOWNLOAD_RETRIES) throw error;
      if (retryDelayMs > 0) await delay(retryDelayMs * (attempt + 1));
      continue;
    }
    if (response.status < 500 || response.status >= 600 || attempt >= DOWNLOAD_RETRIES)
      throw new Error('download failed: HTTP ' + response.status);
    if (retryDelayMs > 0) await delay(retryDelayMs * (attempt + 1));
  }
}

// Writes `bytes` to `path` through a temporary sibling, so a reader never sees a partial file.
function publishFile(path: string, bytes: Buffer): void {
  const partial = path + '.' + randomUUID() + '.part';
  writeFileSync(partial, bytes, { flag: 'wx' });
  try {
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    if (!existsSync(path)) throw error;
  }
}

/** The pinned archive: from the cache when its digest matches, else downloaded and checked. */
export async function pinnedArchive(
  pin: Pick<RuntimePin, 'archive'>,
  cache: string | undefined,
  fetcher: Fetcher = download,
): Promise<Buffer> {
  const cached = cache === undefined ? undefined : join(cache, pin.archive.name);
  if (cached !== undefined && existsSync(cached)) {
    const bytes = readFileSync(cached);
    if (sha256(bytes) !== pin.archive.sha256)
      throw new Error('cached archive has another digest: ' + cached);
    return bytes;
  }
  const bytes = await fetcher(pin.archive.url);
  const digest = sha256(bytes);
  if (digest !== pin.archive.sha256) throw new Error('downloaded archive has digest ' + digest);
  if (cache !== undefined && cached !== undefined) {
    // The cache keeps the checked archive for the next install, written as a whole or not at all.
    mkdirSync(cache, { recursive: true });
    publishFile(cached, bytes);
  }
  return bytes;
}

export interface Installed {
  readonly state: 'installed' | 'present';
  readonly version: string;
  readonly files: number;
  readonly bytes: number;
}

// Test data only. The earlier archive stays in the Windows test cache, outside the runtime
// folder. A release build, an ordinary install and the supervisor never need it.
export const earlierArchive = {
  name: 'python-3.15.2-embed-amd64.zip',
  url: 'https://www.python.org/ftp/python/3.15.2/python-3.15.2-embed-amd64.zip',
  sha256: 'd012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62',
};
export function upgradeCache(): string {
  return join(process.env.RUNNER_TEMP ?? tmpdir(), 'keeper-runtime-cache');
}

export async function prepareUpgradeTest(): Promise<void> {
  await pinnedArchive({ archive: earlierArchive }, upgradeCache());
}

const summary = (state: Installed['state'], pin: RuntimePin): Installed => ({
  state,
  version: pin.version,
  files: pin.files.length,
  bytes: pin.files.reduce((sum, file) => sum + file.size, 0),
});

// A folder that is present answers by its content: the pinned files, or a refusal naming them.
function presentRuntime(target: string, pin: RuntimePin): Installed {
  if (!lstatSync(target).isDirectory()) throw new Error('not a folder: ' + target);
  const problems = runtimeProblems(target, pin.files);
  if (problems.length > 0)
    throw new Error(
      'the runtime folder differs from the pins; remove it and run install again: ' +
        target +
        '\n' +
        problems.join('\n'),
    );
  return summary('present', pin);
}

/**
 * Puts the pinned runtime into `target` unless it is there already. A present folder must hold
 * exactly the pinned files; a new one is written into a temporary sibling, checked and renamed. Of
 * concurrent installs one rename wins; every caller then checks the folder that won.
 */
export async function install(options: {
  readonly target: string;
  readonly cache?: string;
  readonly pin?: RuntimePin;
  readonly fetcher?: Fetcher;
}): Promise<Installed> {
  const { target, cache } = options;
  const pin = options.pin ?? KEEPER_RUNTIME;
  if (existsSync(target)) return presentRuntime(target, pin);
  const entries = readZip(await pinnedArchive(pin, cache, options.fetcher));
  // The whole archive is authenticated first. Account for every entry, even those left out.
  for (const name of pin.omitted ?? [])
    if (!entries.delete(name)) throw new Error('the archive holds other files than the pins name');
  const names = [...entries.keys()].sort();
  const pinned = pin.files.map((file) => file.name).sort();
  if (names.join('\n') !== pinned.join('\n'))
    throw new Error('the archive holds other files than the pins name');
  for (const file of pin.files)
    if (
      entries.get(file.name)!.length !== file.size ||
      sha256(entries.get(file.name)!) !== file.sha256
    )
      throw new Error('the archive entry differs from its pin: ' + file.name);
  const partial = target + '.' + randomUUID() + '.part';
  mkdirSync(partial);
  try {
    for (const [name, content] of entries)
      writeFileSync(join(partial, name), content, { flag: 'wx' });
    const problems = runtimeProblems(partial, pin.files);
    if (problems.length > 0) throw new Error('written runtime differs: ' + problems.join(', '));
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    // Another install published the folder first: its content is the answer.
    if (existsSync(target)) return presentRuntime(target, pin);
    throw error;
  }
  return summary('installed', pin);
}

export interface Invocation {
  readonly verb: 'install';
  readonly cache?: string;
}

/** `install [--cache <absolute folder>]`; anything else refuses. */
export function parseArguments(args: readonly string[]): Invocation {
  const [verb, ...rest] = args;
  if (verb !== 'install') throw new Error('usage: keeper-runtime.ts install [--cache <folder>]');
  if (rest.length === 0) return { verb };
  const [option, value] = rest;
  if (
    rest.length !== 2 ||
    option !== '--cache' ||
    value === undefined ||
    !isAbsolute(value) ||
    resolve(value) !== value
  )
    throw new Error('usage: keeper-runtime.ts install [--cache <absolute folder>]');
  return { verb, cache: value };
}

async function main(args: readonly string[]): Promise<void> {
  try {
    const { cache } = parseArguments(args);
    mkdirSync(dirname(RUNTIME_FOLDER), { recursive: true });
    const result = await install({ target: RUNTIME_FOLDER, ...(cache ? { cache } : {}) });
    if (process.env.GITHUB_JOB === 'windows-test-part') await prepareUpgradeTest();
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write('keeper-runtime: ' + (error as Error).message + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
