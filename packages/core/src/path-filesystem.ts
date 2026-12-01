import { realpath } from 'node:fs';
import { lstat, stat } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { promisify } from 'node:util';
import type { FileFacts, Lookup, PathFileSystem } from './access-types.ts';

const resolveNativePath = promisify(realpath.native);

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
