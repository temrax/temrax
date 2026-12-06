// The proof's runtime: the official Windows x64 embeddable distribution of CPython 3.15.2 from
// python.org, fetched once into a cache outside the repository, checked against the SHA-256 that
// python.org publishes for it and unpacked once with the inbox `tar.exe`. Nothing of it is
// committed. A cached archive with another digest is refused, never replaced.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export const PYTHON_VERSION = '3.15.2';
export const PYTHON_URL = 'https://www.python.org/ftp/python/3.15.2/python-3.15.2-embed-amd64.zip';
export const PYTHON_SHA256 = 'd012f3aa29cf07436dae8aea1fec0fd195c2612a0b059b1f915ae0afb9ad1f62';
/** Overrides the cache folder; the default is `temrax-proof-cache` in the local application data. */
export const CACHE_VARIABLE = 'TEMRAX_PROOF_CACHE';

export interface Runtime {
  readonly folder: string;
  readonly python: string;
  readonly archiveBytes: number;
  readonly unpackedBytes: number;
  readonly files: number;
  readonly fetched: boolean;
}

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

export function cacheFolder(): string {
  const configured = process.env[CACHE_VARIABLE];
  if (configured) return configured;
  const local = process.env['LOCALAPPDATA'];
  if (!local) throw new Error('local application data folder unknown; set ' + CACHE_VARIABLE);
  return join(local, 'temrax-proof-cache');
}

function walk(folder: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      const inner = walk(path);
      files += inner.files;
      bytes += inner.bytes;
    } else if (entry.isFile()) {
      files += 1;
      bytes += statSync(path).size;
    }
  }
  return { files, bytes };
}

async function archive(cache: string): Promise<{ path: string; fetched: boolean }> {
  const path = join(cache, `python-${PYTHON_VERSION}-embed-amd64.zip`);
  if (existsSync(path)) {
    if (sha256(readFileSync(path)) !== PYTHON_SHA256)
      throw new Error('cached archive has another digest: ' + path);
    return { path, fetched: false };
  }
  const response = await fetch(PYTHON_URL);
  if (!response.ok) throw new Error('download failed: HTTP ' + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = sha256(bytes);
  if (digest !== PYTHON_SHA256) throw new Error('downloaded archive has digest ' + digest);
  const partial = path + '.' + randomUUID() + '.part';
  writeFileSync(partial, bytes, { flag: 'wx' });
  try {
    renameSync(partial, path);
  } catch (error) {
    rmSync(partial, { force: true });
    if (!existsSync(path)) throw error;
  }
  return { path, fetched: true };
}

/** The pinned runtime, unpacked in the cache; fetched and unpacked on first use. */
export async function pythonRuntime(): Promise<Runtime> {
  const cache = cacheFolder();
  mkdirSync(cache, { recursive: true });
  const { path, fetched } = await archive(cache);
  const folder = join(cache, `python-${PYTHON_VERSION}-embed-amd64-${PYTHON_SHA256.slice(0, 12)}`);
  const marker = join(folder, '.temrax-unpacked');
  if (!existsSync(marker)) {
    const partial = folder + '.' + randomUUID() + '.part';
    mkdirSync(partial);
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(tar, ['-xf', path, '-C', partial], { windowsHide: true, stdio: 'ignore' });
    const python = join(partial, 'python.exe');
    writeFileSync(join(partial, '.temrax-unpacked'), sha256(readFileSync(python)), { flag: 'wx' });
    try {
      renameSync(partial, folder);
    } catch (error) {
      rmSync(partial, { recursive: true, force: true });
      if (!existsSync(marker)) throw error;
    }
  }
  const python = join(folder, 'python.exe');
  if (readFileSync(marker, 'utf8') !== sha256(readFileSync(python)))
    throw new Error('unpacked python.exe changed: ' + python);
  const size = walk(folder);
  return {
    folder,
    python,
    archiveBytes: statSync(path).size,
    unpackedBytes: size.bytes,
    files: size.files - 1,
    fetched,
  };
}
