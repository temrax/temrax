// What one start of `git ls-files` proves about the index of a checkout, and which index is plain
// enough to be asked at all.
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { TreeEntry } from './git.ts';

const ENTRY_COUNT = 8;
const FIRST_ENTRY = 12;
// Times, device, inode, mode, owner and size of an entry come before the ID of its object.
const BEFORE_OBJECT = 40;
const FLAG_BYTES = 2;
const HAS_MORE_FLAGS = 0x4000;
const NAME_LENGTH = 0xfff;
// The cached trees, the undo of a resolved conflict and the two tables for reading with threads. None
// of them changes which entries the index holds.
const plainExtensions: ReadonlySet<string> = new Set(['TREE', 'REUC', 'EOIE', 'IEOT']);

/**
 * Whether these are the bytes of an index of version 2 that holds its entries itself and nothing that
 * steers how Git reads the working tree. Version 3 brings the flags of a sparse checkout and of
 * `git add -N`; a split index, the untracked cache and the file system monitor are extensions.
 */
export function isPlainIndex(bytes: Buffer, objectBytes: number): boolean {
  if (bytes.length < FIRST_ENTRY + objectBytes) return false;
  if (bytes.toString('latin1', 0, 4) !== 'DIRC' || bytes.readUInt32BE(4) !== 2) return false;
  const end = bytes.length - objectBytes;
  const beforeName = BEFORE_OBJECT + objectBytes + FLAG_BYTES;
  let at = FIRST_ENTRY;
  for (let left = bytes.readUInt32BE(ENTRY_COUNT); left > 0; left -= 1) {
    if (at + beforeName > end) return false;
    const flags = bytes.readUInt16BE(at + beforeName - FLAG_BYTES);
    if ((flags & HAS_MORE_FLAGS) !== 0) return false;
    let name = flags & NAME_LENGTH;
    // A longer name only ends at its NUL.
    if (name === NAME_LENGTH) name = bytes.indexOf(0, at + beforeName) - (at + beforeName);
    if (name < 0) return false;
    // One to eight NULs fill an entry up to a multiple of eight bytes.
    at += (beforeName + name + 8) & ~7;
  }
  while (at < end) {
    if (at + 8 > end || !plainExtensions.has(bytes.toString('latin1', at, at + 4))) return false;
    at += 8 + bytes.readUInt32BE(at + 4);
  }
  return at === end;
}

/** The bytes of the index of a checkout, or `null` when it has none that can be read here. */
export async function indexBytes(
  repository: string,
  store: string | undefined,
): Promise<Buffer | null> {
  try {
    return await readFile(join(store ?? (await gitFolder(repository)), 'index'));
  } catch {
    return null;
  }
}

/** The Git folder of a checkout: `.git` itself, or the one that the file `.git` of a worktree names. */
async function gitFolder(repository: string): Promise<string> {
  const place = join(repository, '.git');
  const text = await readFile(place, 'utf8').catch(() => null);
  const named = text === null ? null : /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(text);
  return named ? resolve(repository, named[1]!) : place;
}

/** What `git ls-files --stage -t -z` says of an index that holds exactly the files of this tree. */
export function stagedTree(entries: readonly TreeEntry[]): Buffer {
  const files = entries.filter(({ mode }) => mode !== '040000');
  return Buffer.from(
    files.map(({ mode, object, path }) => `H ${mode} ${object} 0\t${path}\0`).join(''),
    'utf8',
  );
}

const untrackedTag = Buffer.from('? ');

/**
 * The untracked names in an answer of `git ls-files --stage --others -t -z`, each with its NUL, if the
 * rest of the answer is exactly `staged`; else `null`. Git writes the untracked names first, and a tag
 * before every one: `H` for an entry of the index, another letter for one that is unmerged or not
 * checked out.
 */
export function untrackedBeside(answer: Buffer, staged: Buffer): Buffer | null {
  const border = answer.length - staged.length;
  if (border < 0 || !answer.subarray(border).equals(staged)) return null;
  const names: Buffer[] = [];
  for (let start = 0; start < border;) {
    const end = answer.indexOf(0, start) + 1;
    if (end === 0 || end > border) return null;
    if (!answer.subarray(start, start + untrackedTag.length).equals(untrackedTag)) return null;
    names.push(answer.subarray(start + untrackedTag.length, end));
    start = end;
  }
  return Buffer.concat(names);
}
