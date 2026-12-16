import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { parseExactJson } from '../ci/exact-json.ts';
import { digestLines, readRelease, tarballName, type WorkspacePackage } from '../release.ts';

// The hosted uploader emits ordinary ZIP files. Limit both the download and the
// inflated set. No path from the archive is passed to a filesystem operation.
export const archiveLimit = 64 * 1024 * 1024;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function members(zip: Buffer, expected: Set<string>): Map<string, Buffer> {
  const u16 = (at: number) => zip.readUInt16LE(at);
  const u32 = (at: number) => zip.readUInt32LE(at);
  const end = zip.length - 22;
  assert(
    end >= 0 && u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0,
    'invalid release ZIP',
  );
  assert(
    u16(end + 8) === expected.size && u16(end + 10) === expected.size,
    'unexpected member count',
  );
  const directory = u32(end + 16);
  assert(directory + u32(end + 12) === end, 'invalid ZIP directory');
  let central = directory;
  let local = 0;
  let remaining = archiveLimit;
  const files = new Map<string, Buffer>();
  while (central < end) {
    assert(
      u32(central) === 0x02014b50 && u32(local) === 0x04034b50 && u32(central + 42) === local,
      'overlapping or missing member',
    );
    const flags = u16(central + 8);
    const method = u16(central + 10);
    const attributes = u32(central + 38);
    const packed = u32(central + 20);
    const size = u32(central + 24);
    const length = u16(central + 28);
    // No encryption, alternate names in extra fields, links, device files or ZIP64.
    assert(
      (flags & ~0x808) === 0 && (method === 8 || method === 0) && size > 0 && size <= remaining,
      'unsupported or oversized member',
    );
    assert(
      attributes >>> 28 === 8 &&
        !(attributes & 0x418) &&
        u32(central + 30) === 0 &&
        u16(central + 34) === 0,
      'expected a regular file',
    );
    const raw = zip.subarray(central + 46, central + 46 + length);
    const name = raw.toString('latin1');
    assert(expected.delete(name), 'unexpected or duplicate member');
    assert(
      u16(local + 6) === flags &&
        u16(local + 8) === method &&
        u16(local + 26) === length &&
        u16(local + 28) === 0 &&
        zip.subarray(local + 30, local + 30 + length).equals(raw),
      'inconsistent local header',
    );
    const localFields = local + 14;
    const start = local + 30 + length;
    const finish = start + packed;
    const descriptor = (flags & 8) !== 0;
    local = finish + (descriptor ? 16 : 0);
    assert(
      local <= directory && (!descriptor || u32(finish) === 0x08074b50),
      'invalid data extent',
    );
    const fields = descriptor ? finish + 4 : localFields;
    assert(
      zip.subarray(fields, fields + 12).equals(zip.subarray(central + 16, central + 28)),
      'inconsistent member checksum or size',
    );
    const data = zip.subarray(start, finish);
    const bytes = method === 0 ? data : inflateRawSync(data, { maxOutputLength: size });
    assert(bytes.length === size && crc32(bytes) === u32(central + 16), 'corrupt member');
    files.set(name, bytes);
    remaining -= size;
    central += 46 + length;
  }
  assert(local === directory && central === end && expected.size === 0, 'incomplete ZIP');
  return files;
}

export function checkArtifact(zip: Buffer, digest: string, set: readonly WorkspacePackage[]) {
  assert(
    zip.length <= archiveLimit && digest === 'sha256:' + sha256(zip),
    'archive digest mismatch',
  );
  const tarballs = set.map(({ manifest }) => tarballName(manifest.name, manifest.version));
  assert(
    tarballs.every((name) => /^[a-z0-9][a-z0-9.-]*\.tgz$/.test(name)) &&
      new Set(tarballs).size === set.length,
    'ambiguous tarballs',
  );
  const files = members(
    zip,
    new Set(['release.json', ...tarballs.map((name) => 'tarballs/' + name)]),
  );
  const raw = files.get('release.json')!;
  const parsed = parseExactJson(
    new TextDecoder('utf-8', { fatal: true }).decode(raw),
  ) as ReturnType<typeof readRelease>;
  assert(
    parsed.format === 1 && Array.isArray(parsed.packages) && parsed.packages.length === set.length,
    'wrong package count',
  );
  // The packer writes releaseSet order. Match every position before readRelease
  // uses the manifest's filenames, including the optional platform package.
  for (const [i, { manifest, folder }] of set.entries()) {
    const entry = parsed.packages[i]!;
    assert(
      entry.name === manifest.name &&
        entry.folder === folder &&
        entry.version === manifest.version &&
        entry.private === false &&
        entry.tarball === tarballs[i],
      'release package mismatch at ' + manifest.name,
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'release-check-'));
  try {
    writeFileSync(join(dir, 'release.json'), raw);
    mkdirSync(join(dir, 'tarballs'));
    for (const name of tarballs)
      writeFileSync(join(dir, 'tarballs', name), files.get('tarballs/' + name)!);
    const manifest = readRelease(dir);
    return { manifest, manifestSha256: sha256(raw), digests: digestLines(manifest) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
