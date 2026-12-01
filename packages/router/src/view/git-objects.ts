import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

// One Git object as the object database holds it: its type and its content without the header.
export interface GitObject {
  readonly type: string;
  readonly bytes: Uint8Array;
}

// The only way the view reads a repository. The caller binds it to Git (for example
// `git cat-file`) through the process supervisor; the router checks every object it gets.
export interface GitObjects {
  read(id: string): Promise<GitObject>;
}

export interface TreeEntry {
  readonly mode: string;
  // The raw name bytes; a name need not be valid UTF-8.
  readonly name: Uint8Array;
  readonly id: string;
}

export const MODES = {
  file: '100644',
  executable: '100755',
  link: '120000',
  submodule: '160000',
  tree: '40000',
} as const;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export class GitObjectError extends Error {
  constructor(reason: string) {
    super(`git object: ${reason}`);
    this.name = 'GitObjectError';
  }
}

export function isObjectId(value: unknown): value is string {
  return typeof value === 'string' && OBJECT_ID.test(value);
}

// The id Git gives an object: SHA-1 or SHA-256 over "<type> <size>\0" and the content.
export function objectId(type: string, bytes: Uint8Array, length: 40 | 64): string {
  const hash = createHash(length === 40 ? 'sha1' : 'sha256');
  hash.update(`${type} ${bytes.length}\0`);
  hash.update(bytes);
  return hash.digest('hex');
}

// Reads an object and refuses it unless its content hashes to the requested id and it has the
// expected type, so no reader can hand the view other bytes than the named object.
export async function readVerified(
  objects: GitObjects,
  id: string,
  type: 'commit' | 'tree' | 'blob',
): Promise<Uint8Array> {
  if (!isObjectId(id)) throw new GitObjectError('invalid object id');
  const object = await objects.read(id);
  if (object.type !== type) throw new GitObjectError(`${id} is not a ${type}`);
  if (!(object.bytes instanceof Uint8Array)) throw new GitObjectError(`${id} has no content`);
  if (objectId(type, object.bytes, id.length as 40 | 64) !== id)
    throw new GitObjectError(`${id} does not match its content`);
  return object.bytes;
}

// The tree of a commit: the first header line of a commit object names it.
export function commitTree(bytes: Uint8Array, length: 40 | 64): string {
  const header = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 5 + length));
  const match = /^tree ([0-9a-f]+)$/u.exec(header);
  const tree = match?.[1];
  if (tree === undefined || tree.length !== length || bytes[5 + length] !== 0x0a)
    throw new GitObjectError('commit without a tree line');
  return tree;
}

// Splits a tree object into entries: "<mode> <name>\0<raw id>" repeated.
export function treeEntries(bytes: Uint8Array, length: 40 | 64): TreeEntry[] {
  const raw = length / 2;
  const entries: TreeEntry[] = [];
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const nul = bytes.indexOf(0x00, at);
    if (space < 0 || nul < 0 || space > nul || nul + 1 + raw > bytes.length)
      throw new GitObjectError('malformed tree');
    const mode = new TextDecoder().decode(bytes.subarray(at, space));
    if (!Object.values(MODES).includes(mode as (typeof MODES)[keyof typeof MODES]))
      throw new GitObjectError('unknown tree entry mode');
    const name = bytes.slice(space + 1, nul);
    if (name.length === 0) throw new GitObjectError('empty tree entry name');
    const id = Buffer.from(bytes.subarray(nul + 1, nul + 1 + raw)).toString('hex');
    entries.push({ mode, name, id });
    at = nul + 1 + raw;
  }
  return entries;
}
