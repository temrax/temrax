import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { readArchive } from '@temrax/ci-github-actions';
import { writeZip, type ZipEntry, type ZipOptions } from './support/zip.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const report = encode('<testsuites/>\n');
const digest = sha256(report);
const manifest: ZipEntry = { name: 'manifest.json', bytes: encode('{}') };
const evidence: ZipEntry = { name: `evidence/${digest}`, bytes: report };
const invalid = (error: unknown) => error instanceof CiRefusal && error.code === 'archive_invalid';
const refused = (entries: readonly ZipEntry[], options: ZipOptions = {}, label = '') =>
  assert.throws(() => readArchive(writeZip(entries, options)), invalid, label);

test('archive: the shard layout reads in memory, stored or deflated', () => {
  for (const method of [0, 8]) {
    const files = readArchive(
      writeZip([
        { ...manifest, method },
        { ...evidence, method },
      ]),
    );
    assert.deepEqual([...files.keys()], ['manifest.json', `evidence/${digest}`]);
    assert.deepEqual(files.get(`evidence/${digest}`), report);
  }
  // A folder entry for `evidence/`, as Unix or MS-DOS hosts write it, holds no file.
  for (const folder of [
    { name: 'evidence/', mode: 0o040755, method: 0 },
    { name: 'evidence/', host: 0, dosAttributes: 0x10, method: 0 },
  ])
    assert.deepEqual(
      [...readArchive(writeZip([folder, manifest, evidence])).keys()],
      ['manifest.json', `evidence/${digest}`],
    );
  // A data descriptor flag and an archive comment are allowed.
  readArchive(writeZip([{ ...manifest, flags: 0x0008 }, evidence], { comment: 'toy' }));
  readArchive(writeZip([manifest, { ...evidence, flags: 0x0008, unsignedDescriptor: true }]));
});

test('archive: a name that could leave the evidence folder refuses the whole archive', () => {
  const names = [
    '../manifest.json',
    '/manifest.json',
    'C:/evidence/' + digest,
    'evidence/../manifest.json',
    `evidence\\${digest}`,
    `evidence/${digest}/x`,
    `evidence//${digest}`,
    `./evidence/${digest}`,
    `evidence/${digest.toUpperCase()}`,
    `evidence/${digest}\u0000`,
    'manifest.json/',
    'other.json',
    'Manifest.json',
    `x/evidence/${digest}`,
  ];
  for (const name of names) refused([manifest, { name, bytes: report }], {}, name);
});

test('archive: links, devices, other folders and unknown hosts refuse', () => {
  const kinds: [string, Partial<ZipEntry>][] = [
    ['link', { mode: 0o120777 }],
    ['fifo', { mode: 0o010644 }],
    ['device', { mode: 0o060644 }],
    ['folder bit on a file name', { mode: 0o040755 }],
    ['DOS folder bit on a file name', { host: 0, dosAttributes: 0x10 }],
    ['NTFS host', { host: 10 }],
    ['macOS host', { host: 19 }],
  ];
  for (const [label, change] of kinds) refused([manifest, { ...evidence, ...change }], {}, label);
  refused([manifest, { name: 'other/', mode: 0o040755, method: 0 }, evidence], {}, 'other folder');
  refused(
    [manifest, { name: 'evidence/', mode: 0o040755, method: 0, bytes: encode('x') }, evidence],
    {},
    'folder with data',
  );
});

test('archive: encryption, ZIP64, other methods and disagreeing headers refuse', () => {
  const cases: [string, readonly ZipEntry[], ZipOptions?][] = [
    ['duplicate name', [manifest, evidence, evidence]],
    ['encrypted', [manifest, { ...evidence, flags: 0x0001 }]],
    ['strong encryption', [manifest, { ...evidence, flags: 0x0040 }]],
    ['method 12', [manifest, { ...evidence, method: 12 }]],
    ['ZIP64 extra', [manifest, { ...evidence, extra: new Uint8Array([1, 0, 0, 0]) }]],
    ['broken extra', [manifest, { ...evidence, extra: new Uint8Array([9, 9, 8, 0]) }]],
    ['ZIP64 locator', [manifest, evidence], { zip64Locator: true }],
    ['wrong CRC', [manifest, { ...evidence, centralCrc: 1 }]],
    ['wrong size', [manifest, { ...evidence, centralSize: report.length + 1 }]],
    ['size zero', [manifest, { ...evidence, centralSize: 0 }]],
    ['local name differs', [manifest, { ...evidence, localName: '../x' + 'y'.repeat(70) }]],
    ['overlapping entries', [manifest, evidence], { overlap: true }],
    ['bytes between data and directory', [manifest, evidence], { gap: 4 }],
    ['no entries', []],
  ];
  for (const [label, entries, options] of cases) refused(entries, options, label);
  for (const bytes of [new Uint8Array(), new Uint8Array(21), encode('PK not an archive at all..')])
    assert.throws(() => readArchive(bytes), invalid);
  // Trailing bytes after the end record are not a comment.
  const archive = writeZip([manifest, evidence]);
  assert.throws(() => readArchive(new Uint8Array([...archive, 0])), invalid);
});

test('archive: limits hold before and after inflation', () => {
  const big = new Uint8Array(1024 * 1024);
  const bomb = writeZip([manifest, { name: `evidence/${sha256(big)}`, bytes: big }]);
  assert.ok(bomb.length < 4096);
  assert.throws(
    () => readArchive(bomb, { entry: 1024 * 1024 - 1, total: 1 << 30, entries: 10 }),
    invalid,
  );
  assert.throws(
    () => readArchive(bomb, { entry: 1 << 30, total: 1024 * 1024, entries: 10 }),
    invalid,
  );
  assert.throws(() => readArchive(bomb, { entry: 1 << 30, total: 1 << 30, entries: 1 }), invalid);
  assert.equal(readArchive(bomb).size, 2);
});
