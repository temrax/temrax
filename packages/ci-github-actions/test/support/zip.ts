// A small ZIP writer for invented test archives, with switches for the malformed shapes the
// archive reader must refuse. It writes what GitHub's artifact archives hold: a local header and
// data per entry, then the central directory and its end record.
import { crc32, deflateRawSync } from 'node:zlib';

export interface ZipEntry {
  readonly name: string;
  readonly bytes?: Uint8Array;
  /** 0 stored, 8 deflated (the default). */
  readonly method?: number;
  /** Unix mode written into the external attributes (host Unix); a regular file by default. */
  readonly mode?: number;
  /** The host byte of "version made by": 3 Unix (default), 0 MS-DOS, others as given. */
  readonly host?: number;
  readonly flags?: number;
  /** MS-DOS attribute bits (low byte of the external attributes). */
  readonly dosAttributes?: number;
  /** Overrides of what the central directory states. */
  readonly centralSize?: number;
  readonly centralCrc?: number;
  readonly localName?: string;
  readonly extra?: Uint8Array;
  /** With flag bit 3: a data descriptor without its signature. */
  readonly unsignedDescriptor?: boolean;
}
export interface ZipOptions {
  /** Bytes after the last entry's data, before the central directory. */
  readonly gap?: number;
  /** Writes a ZIP64 end-of-central-directory locator before the end record. */
  readonly zip64Locator?: boolean;
  /** Points every entry at the first entry's local header. */
  readonly overlap?: boolean;
  readonly comment?: string;
}

export function writeZip(entries: readonly ZipEntry[], options: ZipOptions = {}): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const offsets: number[] = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry.bytes ?? new Uint8Array());
    const method = entry.method ?? 8;
    const data = method === 8 ? deflateRawSync(bytes) : bytes;
    const name = Buffer.from(entry.name, 'latin1');
    const localName = Buffer.from(entry.localName ?? entry.name, 'latin1');
    const extra = Buffer.from(entry.extra ?? new Uint8Array());
    const crc = crc32(bytes);
    const flags = entry.flags ?? 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(localName.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const at = options.overlap && offsets.length > 0 ? offsets[0]! : offset;
    offsets.push(at);
    // With bit 3 the sizes follow the data in a descriptor, as streaming writers do.
    const descriptor = Buffer.alloc(
      (flags & 0x0008) === 0 ? 0 : entry.unsignedDescriptor ? 12 : 16,
    );
    if (descriptor.length > 0) {
      local.fill(0, 14, 26);
      local.writeUInt16LE(localName.length, 26);
      local.writeUInt16LE(extra.length, 28);
      const start = descriptor.length - 12;
      if (start) descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, start);
      descriptor.writeUInt32LE(data.length, start + 4);
      descriptor.writeUInt32LE(bytes.length, start + 8);
    }
    locals.push(local, localName, extra, data, descriptor);
    offset += local.length + localName.length + extra.length + data.length + descriptor.length;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(((entry.host ?? 3) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(entry.centralCrc ?? crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(entry.centralSize ?? bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    const mode = entry.mode ?? 0o100644;
    central.writeUInt32LE(
      (((entry.host ?? 3) === 3 ? mode : 0) * 0x10000 + (entry.dosAttributes ?? 0)) >>> 0,
      38,
    );
    central.writeUInt32LE(at, 42);
    centrals.push(central, name, extra);
  }
  const gap = Buffer.alloc(options.gap ?? 0);
  const centralOffset = offset + gap.length;
  const central = Buffer.concat(centrals);
  const comment = Buffer.from(options.comment ?? '', 'latin1');
  const parts = [...locals, gap, central];
  if (options.zip64Locator) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    parts.push(locator);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(centralOffset, 16);
  end.writeUInt16LE(comment.length, 20);
  parts.push(end, comment);
  return new Uint8Array(Buffer.concat(parts));
}
