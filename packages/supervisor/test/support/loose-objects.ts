// Loose Git objects of a test repository, read and written behind Git's back.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

export const looseFile = (repository: string, object: string): string =>
  join(repository, '.git', 'objects', object.slice(0, 2), object.slice(2));

/** The bytes of an object file with this content, whatever name the file has. */
export const objectFile = (type: 'blob' | 'commit' | 'tree', content: string | Buffer): Buffer => {
  const bytes = Buffer.from(content);
  return deflateSync(Buffer.concat([Buffer.from(`${type} ${bytes.length}\0`), bytes]));
};

/** Puts the bytes of an object file behind the name of an object; the answer puts the old ones back. */
export function swapObjectFile(repository: string, object: string, bytes: Buffer): () => void {
  const file = looseFile(repository, object);
  const original = readFileSync(file);
  chmodSync(file, 0o644);
  writeFileSync(file, bytes);
  return () => writeFileSync(file, original);
}
