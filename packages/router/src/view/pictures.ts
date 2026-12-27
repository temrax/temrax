import { crc32, inflateSync } from 'node:zlib';
import { RouterRefusal } from '../refusal.ts';
import { ROUTER_LIMIT_DEFAULTS } from '../limits.ts';
import { sha256 } from './view.ts';

export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const MAX_DIMENSION = 32_768;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;

export interface Picture {
  readonly name: string;
  readonly type: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly base64: string;
  readonly digest: string;
  readonly width: number;
  readonly height: number;
}

interface Dimensions {
  readonly width: number;
  readonly height: number;
}

const PNG_CHANNELS: Readonly<Record<number, { channels: number; depths: readonly number[] }>> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

const ADAM7: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function pngDecodedLayout(
  width: number,
  height: number,
  channels: number,
  depth: number,
  interlace: number,
): { readonly total: number; readonly passes: readonly { rows: number; stride: number }[] } | null {
  const passes: { rows: number; stride: number }[] = [];
  let total = 0;
  const add = (w: number, h: number) => {
    if (w <= 0 || h <= 0) return true;
    const stride = 1 + Math.ceil((w * channels * depth) / 8);
    total += h * stride;
    if (!Number.isSafeInteger(total) || total > MAX_DECODED_BYTES) return false;
    passes.push({ rows: h, stride });
    return true;
  };
  if (interlace === 0) {
    if (!add(width, height)) return null;
  } else {
    for (const [x0, y0, dx, dy] of ADAM7) {
      if (!add(Math.ceil((width - x0) / dx), Math.ceil((height - y0) / dy))) return null;
    }
  }
  return total > 0 ? { total, passes } : null;
}

// Verify the PNG container, checksums, and inflated scanlines before release so a
// truncated or corrupt pixel stream never reaches a client that might silently drop it.
function png(bytes: Buffer): Dimensions | null {
  if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  const idats: Buffer[] = [];
  let width = 0;
  let height = 0;
  let depth = 0;
  let color = -1;
  let interlace = -1;
  let palette = false;
  let idatPhase: 'before' | 'during' | 'after' = 'before';
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos);
    const end = pos + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end))
      return null;
    const chunk = bytes.toString('latin1', pos + 4, pos + 8);
    if (pos === 8) {
      if (chunk !== 'IHDR' || length !== 13) return null;
      width = bytes.readUInt32BE(16);
      height = bytes.readUInt32BE(20);
      depth = bytes[24]!;
      color = bytes[25]!;
      const compression = bytes[26]!;
      const filter = bytes[27]!;
      interlace = bytes[28]!;
      if (
        width < 1 ||
        height < 1 ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION ||
        compression !== 0 ||
        filter !== 0 ||
        (interlace !== 0 && interlace !== 1)
      )
        return null;
      const spec = PNG_CHANNELS[color];
      if (!spec || !spec.depths.includes(depth)) return null;
    } else if (chunk === 'acTL') {
      // Static PNG only; refuse APNG animations.
      return null;
    } else if (chunk === 'PLTE') {
      if (idatPhase !== 'before' || length < 3 || length > 768 || length % 3 !== 0) return null;
      palette = true;
    } else if (chunk === 'IDAT') {
      if (idatPhase === 'after') return null;
      idatPhase = 'during';
      if (length > 0) idats.push(bytes.subarray(pos + 8, end));
    } else {
      if (idatPhase === 'during') idatPhase = 'after';
      if (chunk === 'IEND') {
        if (length !== 0 || end + 4 !== bytes.length || idats.length === 0) return null;
        if (color === 3 && !palette) return null;
        const spec = PNG_CHANNELS[color]!;
        const layout = pngDecodedLayout(width, height, spec.channels, depth, interlace);
        if (!layout) return null;
        let raw: Buffer;
        try {
          raw = inflateSync(Buffer.concat(idats), { maxOutputLength: layout.total + 1 });
        } catch {
          return null;
        }
        if (raw.length !== layout.total) return null;
        let offset = 0;
        for (const { rows, stride } of layout.passes) {
          for (let row = 0; row < rows; row++) {
            if (raw[offset]! > 4) return null;
            offset += stride;
          }
        }
        return { width, height };
      }
    }
    pos = end + 4;
  }
  return null;
}

function jpeg(bytes: Buffer): Dimensions | null {
  if (
    bytes.length < 12 ||
    bytes.readUInt16BE(0) !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return null;
  let width = 0;
  let height = 0;
  let components = 0;
  let scans = 0;
  let pos = 2;
  while (pos < bytes.length - 2) {
    if (bytes[pos++] !== 0xff) return null;
    while (pos < bytes.length && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.length) return null;
    const marker = bytes[pos++]!;
    if (marker === 0xd9) return scans > 0 && pos === bytes.length ? { width, height } : null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(pos);
    if (length < 2 || pos + length > bytes.length - 2) return null;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 11) return null;
      const precision = bytes[pos + 2]!;
      const h = bytes.readUInt16BE(pos + 3);
      const w = bytes.readUInt16BE(pos + 5);
      const c = bytes[pos + 7]!;
      if (
        (precision !== 8 && precision !== 12) ||
        w < 1 ||
        h < 1 ||
        w > MAX_DIMENSION ||
        h > MAX_DIMENSION ||
        c < 1 ||
        c > 4 ||
        length !== 8 + c * 3
      )
        return null;
      width = w;
      height = h;
      components = c;
    }
    if (marker === 0xda) {
      if (!width || !height) return null;
      const ns = bytes[pos + 2]!;
      if (ns < 1 || ns > components || length !== 6 + ns * 2) return null;
      pos += length;
      const scanStart = pos;
      let foundEnd = false;
      while (pos < bytes.length - 1) {
        if (bytes[pos] === 0xff) {
          const next = bytes[pos + 1]!;
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            pos += 2;
            continue;
          }
          if (next === 0xff) {
            pos += 1;
            continue;
          }
          foundEnd = pos > scanStart;
          break;
        }
        pos += 1;
      }
      if (!foundEnd) return null;
      scans += 1;
      continue;
    }
    pos += length;
  }
  return scans > 0 && pos === bytes.length - 2 ? { width, height } : null;
}

function webp(bytes: Buffer): Dimensions | null {
  if (
    bytes.length < 20 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('latin1', 8, 12) !== 'WEBP'
  )
    return null;
  let dimensions: Dimensions | null = null;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const chunk = bytes.toString('latin1', pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + size > bytes.length) return null;
    if (chunk === 'VP8X') {
      // Static WebP only; refuse animation bit (0x02).
      if (size < 10 || (bytes[pos]! & 0x02) !== 0) return null;
    }
    if (chunk === 'ANIM' || chunk === 'ANMF') return null;
    if (chunk === 'VP8 ') {
      if (
        size <= 10 ||
        (bytes[pos]! & 1) !== 0 ||
        bytes.toString('hex', pos + 3, pos + 6) !== '9d012a'
      )
        return null;
      const width = bytes.readUInt16LE(pos + 6) & 0x3fff;
      const height = bytes.readUInt16LE(pos + 8) & 0x3fff;
      if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
      dimensions = { width, height };
    }
    if (chunk === 'VP8L') {
      if (size <= 5 || bytes[pos] !== 0x2f) return null;
      const bits = bytes.readUInt32LE(pos + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION) return null;
      dimensions = { width, height };
    }
    pos += size + (size % 2);
  }
  return pos === bytes.length ? dimensions : null;
}

export function checkPictureCount(count: number) {
  if (!Number.isSafeInteger(count) || count < 1 || count > ROUTER_LIMIT_DEFAULTS.imageLimit)
    throw new RouterRefusal(
      'image_limit_exceeded',
      'Supply one to eight pictures, including the reference.',
    );
}

// A frozen base64 string preserves the exact bytes even if the caller reuses its buffer.
export function bindPictures(input: readonly Uint8Array[]): readonly Picture[] {
  checkPictureCount(input.length);
  return Object.freeze(
    Array.from(input, (source, index): Picture => {
      if (!(source instanceof Uint8Array))
        throw new RouterRefusal('image_invalid', 'Expected picture bytes.');
      if (source.byteLength > MAX_PICTURE_BYTES)
        throw new RouterRefusal('image_too_large', 'A picture exceeds 5 MiB.');
      const bytes = Buffer.from(source);
      const pngSize = png(bytes);
      const jpegSize = pngSize ? null : jpeg(bytes);
      const webpSize = pngSize || jpegSize ? null : webp(bytes);
      const decoded = pngSize
        ? { kind: 'png' as const, size: pngSize }
        : jpegSize
          ? { kind: 'jpeg' as const, size: jpegSize }
          : webpSize
            ? { kind: 'webp' as const, size: webpSize }
            : null;
      if (!decoded)
        throw new RouterRefusal('image_invalid', 'Expected a static PNG, JPEG or WebP picture.');
      return Object.freeze({
        name: `image-${index + 1}.${decoded.kind}`,
        type: `image/${decoded.kind}` as const,
        base64: bytes.toString('base64'),
        digest: sha256(bytes),
        width: decoded.size.width,
        height: decoded.size.height,
      });
    }),
  );
}
