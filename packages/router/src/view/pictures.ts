import { crc32 } from 'node:zlib';
import { RouterRefusal } from '../refusal.ts';
import { ROUTER_LIMIT_DEFAULTS } from '../limits.ts';
import { sha256 } from './view.ts';

export const MAX_PICTURE_BYTES = 5 * 1024 * 1024;

export interface Picture {
  readonly name: string;
  readonly type: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly base64: string;
  readonly digest: string;
}

// Check the container before release. A signature on its own or a truncated capture
// is insufficient. Pixel decoding belongs to the client.
function png(bytes: Buffer): boolean {
  if (bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
  let data = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(pos);
    const end = pos + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end))
      return false;
    const chunk = bytes.toString('latin1', pos + 4, pos + 8);
    if (
      pos === 8 &&
      (chunk !== 'IHDR' || length !== 13 || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20))
    )
      return false;
    if (chunk === 'IDAT' && length > 0) data = true;
    if (chunk === 'IEND') return data && !length && end + 4 === bytes.length;
    pos = end + 4;
  }
  return false;
}

function jpeg(bytes: Buffer): boolean {
  if (
    bytes.length < 12 ||
    bytes.readUInt16BE() !== 0xffd8 ||
    bytes.readUInt16BE(bytes.length - 2) !== 0xffd9
  )
    return false;
  let frame = false;
  for (let pos = 2; pos + 4 < bytes.length;) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    if (pos + 3 > bytes.length) return false;
    const marker = bytes[pos++]!;
    const length = bytes.readUInt16BE(pos);
    if (length < 2 || pos + length >= bytes.length - 2) return false;
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      frame = length >= 11 && !!bytes.readUInt16BE(pos + 3) && !!bytes.readUInt16BE(pos + 5);
    if (marker === 0xda) return frame && length >= 8;
    pos += length;
  }
  return false;
}

function webp(bytes: Buffer): boolean {
  if (
    bytes.length < 20 ||
    bytes.toString('latin1', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('latin1', 8, 12) !== 'WEBP'
  )
    return false;
  let data = false;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const chunk = bytes.toString('latin1', pos, pos + 4);
    const size = bytes.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + size > bytes.length) return false;
    if (chunk === 'VP8 ') data = size > 10 && bytes.toString('hex', pos + 3, pos + 6) === '9d012a';
    if (chunk === 'VP8L') data = size > 5 && bytes[pos] === 0x2f;
    pos += size + (size % 2);
  }
  return pos === bytes.length && data;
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
      const kind = png(bytes) ? 'png' : jpeg(bytes) ? 'jpeg' : webp(bytes) ? 'webp' : null;
      if (!kind)
        throw new RouterRefusal('image_invalid', 'Expected a static PNG, JPEG or WebP picture.');
      return Object.freeze({
        name: `image-${index + 1}.${kind}`,
        type: `image/${kind}` as const,
        base64: bytes.toString('base64'),
        digest: sha256(bytes),
      });
    }),
  );
}
