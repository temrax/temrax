import { lstatSync, realpath, rmSync, unlinkSync } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import type { FileFacts, Lookup, PathFileSystem } from './access-types.ts';
import { decodeNativePath } from './path-encoding.ts';

// Node 24.12 rmSync can leave a dangling link or treat a directory link as a directory.
// Callers supply a final entry name under a parent they already trust.
// Recursion applies only to a real directory, even when the final link points to a file.
export function removeEntry(
  path: string,
  options: { recursive?: boolean; maxRetries?: number } = {},
): void {
  try {
    if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
    else rmSync(path, { ...options, force: true });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

function resolveNativePath(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    realpath.native(path, { encoding: 'buffer' }, (error, bytes) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        // An unrepresentable native name must not select a different directory after decoding.
        resolve(decodeNativePath(bytes));
      } catch {
        reject(new Error('Native path is not representable as UTF-8'));
      }
    });
  });
}

async function lookup<T>(read: () => Promise<T>): Promise<Lookup<T>> {
  try {
    return { status: 'found', value: await read() };
  } catch (error) {
    return {
      status:
        error instanceof Error && 'code' in error && error.code === 'ENOENT'
          ? 'not_found'
          : 'failed',
    };
  }
}

function facts(value: BigIntStats): FileFacts {
  return {
    device: value.dev.toString(),
    inode: value.ino.toString(),
    links: value.nlink.toString(),
    kind: value.isFile()
      ? 'file'
      : value.isDirectory()
        ? 'directory'
        : value.isSymbolicLink()
          ? 'link'
          : 'other',
  };
}

export const nativePathFileSystem: PathFileSystem = {
  flavour: process.platform === 'win32' ? 'win32' : 'posix',
  realpath: (path) => lookup(() => resolveNativePath(path)),
  lstat: (path) => lookup(async () => facts(await lstat(path, { bigint: true }))),
  stat: (path) => lookup(async () => facts(await stat(path, { bigint: true }))),
};
