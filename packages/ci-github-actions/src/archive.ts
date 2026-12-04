// Reads a CI artifact archive (ZIP) in memory; nothing of it is ever extracted to disk, so no name
// in it can reach a path. Only the subset the shard layout needs is accepted: `manifest.json` and
// `evidence/<sha256>` regular files, stored or deflated, without encryption or ZIP64. Anything
// else refuses the whole archive (claim 8 at the artifact boundary).
import { crc32, inflateRawSync } from 'node:zlib';
import { CiRefusal } from '@temrax/core/ci';

export interface ArchiveLimits {
  /** Most bytes of one entry and of all entries together after inflation. */
  readonly entry: number;
  readonly total: number;
  readonly entries: number;
}
export const archiveLimits: ArchiveLimits = Object.freeze({
  entry: 64 * 1024 * 1024,
  total: 256 * 1024 * 1024,
  entries: 4096 + 2,
});
export const manifestName = 'manifest.json';
const evidenceFolder = 'evidence/';
const entryName = /^(?:manifest\.json|evidence\/[0-9a-f]{64})$/u;
const refuse = () => new CiRefusal('archive_invalid');

const centralSignature = 0x02014b50;
const localSignature = 0x04034b50;
const endSignature = 0x06054b50;
const zip64LocatorSignature = 0x07064b50;
const descriptorSignature = 0x08074b50;
// Host systems whose external attributes this reader understands: MS-DOS and Unix.
const dosHost = 0;
const unixHost = 3;
const typeMask = 0o170000;
const regularFile = 0o100000;
const directory = 0o040000;
const dosDirectory = 0x10;

interface CentralEntry {
  readonly name: string;
  readonly nameBytes: Uint8Array;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressed: number;
  readonly size: number;
  readonly offset: number;
  readonly folder: boolean;
}

/**
 * Length of the data descriptor after an entry written with bit 3: CRC and sizes, with or without
 * its signature, equal to the central directory. Without bit 3 there is none.
 */
function descriptorLength(view: DataView, entry: CentralEntry, at: number, limit: number): number {
  if ((entry.flags & 0x0008) === 0) return 0;
  const signed = at + 4 <= limit && view.getUint32(at, true) === descriptorSignature;
  const start = signed ? at + 4 : at;
  if (start + 12 > limit) throw refuse();
  if (
    view.getUint32(start, true) !== entry.crc ||
    view.getUint32(start + 4, true) !== entry.compressed ||
    view.getUint32(start + 8, true) !== entry.size
  )
    throw refuse();
  return start + 12 - at;
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** The extra field holds well-formed blocks and no ZIP64 block. */
function checkExtra(view: DataView, start: number, length: number): void {
  let at = start;
  const end = start + length;
  while (at < end) {
    if (at + 4 > end) throw refuse();
    const id = view.getUint16(at, true);
    const size = view.getUint16(at + 2, true);
    if (id === 0x0001 || at + 4 + size > end) throw refuse();
    at += 4 + size;
  }
}

/** The kind of an entry from its external attributes; links and other types refuse. */
function isFolder(madeBy: number, external: number): boolean {
  const host = madeBy >>> 8;
  if (host === unixHost) {
    const type = (external >>> 16) & typeMask;
    if (type === directory) return true;
    if (type !== regularFile && type !== 0) throw refuse();
    return (external & dosDirectory) !== 0;
  }
  if (host !== dosHost) throw refuse();
  return (external & dosDirectory) !== 0;
}

function readCentral(
  bytes: Uint8Array,
  view: DataView,
  limits: ArchiveLimits,
): { entries: CentralEntry[]; centralOffset: number } {
  // The end record lies exactly at the end, after its comment.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1)
    if (
      view.getUint32(at, true) === endSignature &&
      at + 22 + view.getUint16(at + 20, true) === bytes.length
    ) {
      end = at;
      break;
    }
  if (end < 0) throw refuse();
  if (end >= 20 && view.getUint32(end - 20, true) === zip64LocatorSignature) throw refuse();
  const disk = view.getUint16(end + 4, true);
  const centralDisk = view.getUint16(end + 6, true);
  const onDisk = view.getUint16(end + 8, true);
  const total = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const centralOffset = view.getUint32(end + 16, true);
  if (disk !== 0 || centralDisk !== 0 || onDisk !== total) throw refuse();
  if (total === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
    throw refuse();
  if (total === 0 || total > limits.entries || centralOffset + centralSize !== end) throw refuse();
  const entries: CentralEntry[] = [];
  let at = centralOffset;
  for (let index = 0; index < total; index += 1) {
    if (at + 46 > end || view.getUint32(at, true) !== centralSignature) throw refuse();
    const madeBy = view.getUint16(at + 4, true);
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const startDisk = view.getUint16(at + 34, true);
    const external = view.getUint32(at + 38, true);
    const offset = view.getUint32(at + 42, true);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > end || startDisk !== 0) throw refuse();
    // Bit 0 and bit 6 mark encryption; only stored (0) and deflated (8) data is read.
    if ((flags & 0x0041) !== 0 || (method !== 0 && method !== 8)) throw refuse();
    if (compressed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw refuse();
    checkExtra(view, at + 46 + nameLength, extraLength);
    const nameBytes = bytes.subarray(at + 46, at + 46 + nameLength);
    // Names are plain ASCII in the accepted forms; nothing is normalized before the check.
    const name = Buffer.from(nameBytes).toString('latin1');
    const folder = isFolder(madeBy, external);
    if (folder ? name !== evidenceFolder || size !== 0 || compressed !== 0 : !entryName.test(name))
      throw refuse();
    if (size > limits.entry) throw refuse();
    entries.push({ name, nameBytes, flags, method, crc, compressed, size, offset, folder });
    at = next;
  }
  if (at !== end) throw refuse();
  if (new Set(entries.map(({ name }) => name)).size !== entries.length) throw refuse();
  return { entries, centralOffset };
}

/**
 * The files of an artifact archive by name (`manifest.json`, `evidence/<sha256>`). The central
 * directory, each local header, the sizes, the CRC-32 and the limits must agree, and no two
 * entries may share bytes; anything else refuses with `archive_invalid`.
 */
export function readArchive(
  bytes: Uint8Array,
  limits: ArchiveLimits = archiveLimits,
): ReadonlyMap<string, Uint8Array> {
  if (!(bytes instanceof Uint8Array) || bytes.length < 22) throw refuse();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { entries, centralOffset } = readCentral(bytes, view, limits);
  const files = new Map<string, Uint8Array>();
  let total = 0;
  let previousEnd = 0;
  for (const entry of [...entries].sort((left, right) => left.offset - right.offset)) {
    const at = entry.offset;
    // Entries lie one after another from the first byte; no byte is shared or left unread.
    if (at !== previousEnd || at + 30 > centralOffset) throw refuse();
    if (view.getUint32(at, true) !== localSignature) throw refuse();
    const flags = view.getUint16(at + 6, true);
    const method = view.getUint16(at + 8, true);
    const nameLength = view.getUint16(at + 26, true);
    const extraLength = view.getUint16(at + 28, true);
    if (flags !== entry.flags || method !== entry.method) throw refuse();
    // Without a data descriptor (bit 3) the local header repeats CRC and sizes.
    if ((flags & 0x0008) === 0) {
      if (view.getUint32(at + 14, true) !== entry.crc) throw refuse();
      if (view.getUint32(at + 18, true) !== entry.compressed) throw refuse();
      if (view.getUint32(at + 22, true) !== entry.size) throw refuse();
    }
    const nameStart = at + 30;
    if (!equalBytes(bytes.subarray(nameStart, nameStart + nameLength), entry.nameBytes))
      throw refuse();
    checkExtra(view, nameStart + nameLength, extraLength);
    const dataStart = nameStart + nameLength + extraLength;
    const dataEnd = dataStart + entry.compressed;
    previousEnd = dataEnd + descriptorLength(view, entry, dataEnd, centralOffset);
    if (previousEnd > centralOffset) throw refuse();
    const data = bytes.subarray(dataStart, dataEnd);
    let content: Uint8Array;
    if (entry.method === 0) content = data;
    else
      try {
        content = inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) });
      } catch {
        throw refuse();
      }
    if (content.length !== entry.size || crc32(content) !== entry.crc) throw refuse();
    total += entry.size;
    if (total > limits.total) throw refuse();
    if (!entry.folder) files.set(entry.name, new Uint8Array(content));
  }
  if (previousEnd !== centralOffset) throw refuse();
  return files;
}
