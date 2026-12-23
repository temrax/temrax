import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import {
  filterTreeMetadata,
  MAX_BLOB_BYTES,
  type SecurityRules,
  type TreeMetadataEntry,
} from '../src/index.ts';

const enc = (path: string) => new Uint8Array(Buffer.from(path, 'utf8'));
const oid = (n: number) => n.toString(16).padStart(40, '0');
const entry = (
  path: string | Uint8Array,
  bytes: number | null = 10,
  mode = '100644',
  id = oid(1),
): TreeMetadataEntry => ({
  rawPath: typeof path === 'string' ? enc(path) : path,
  mode,
  id,
  bytes,
});

const baseSecurity: SecurityRules = {
  exclude: ['vendor', 'docs/private/**'],
  secretPatterns: ['CUSTOM_SECRET_[0-9]{4}'],
};

test('filterTreeMetadata withholds excluded, secret-named, non-UTF-8, unsafe, link, submodule and oversized entries before counting', () => {
  const secretToken = ['sk', '-', 'A1b2'.repeat(5)].join('');
  const nonUtf8Leaf = new Uint8Array([0x73, 0x72, 0x63, 0x2f, 0xff, 0x2e, 0x74, 0x78, 0x74]); // src/\xff.txt
  const nonUtf8Dir = new Uint8Array([0xff, 0x2f, 0x61, 0x2e, 0x74, 0x78, 0x74]); // \xff/a.txt

  const entries: TreeMetadataEntry[] = [
    entry('src/app.ts', 120, '100644', oid(1)),
    entry('src/exact-limit.txt', MAX_BLOB_BYTES, '100644', oid(2)),
    entry('src/over-limit.txt', MAX_BLOB_BYTES + 1, '100644', oid(3)),
    entry('.env.local', 40, '100644', oid(4)),
    entry('certs/server.PEM', 40, '100644', oid(5)),
    entry('vendor/lib/a.js', 40, '100644', oid(6)),
    entry('vendor/lib/b.js', 40, '100644', oid(7)),
    entry('docs/private/a/secret.md', 40, '100644', oid(8)),
    entry(`notes/${secretToken}.txt`, 40, '100644', oid(9)),
    entry('dir/CUSTOM_SECRET_1234/file.txt', 40, '100644', oid(10)),
    entry('sub/aux.txt', 40, '100644', oid(11)),
    entry('sub/trailing.', 40, '100644', oid(12)),
    entry('link.txt', 8, '120000', oid(13)),
    entry('submod', null, '160000', oid(14)),
    entry(nonUtf8Leaf, 12, '100644', oid(15)),
    entry(nonUtf8Dir, 12, '100644', oid(16)),
  ];

  const filtered = filterTreeMetadata(entries, baseSecurity, 'base');

  // Only valid releasable entries within MAX_BLOB_BYTES enter releasable.
  assert.deepEqual(
    filtered.releasable.map((item) => item.path),
    ['src/app.ts', 'src/exact-limit.txt'],
  );

  // Excluded directory collapses once with zero child entries leaked.
  const vendorWithheld = filtered.withheld.filter((item) => item.path.startsWith('vendor'));
  assert.deepEqual(vendorWithheld, [
    { path: 'vendor/', reason: 'excluded', mode: '40000', id: '' },
  ]);

  // Secret-like names and non-UTF-8 bytes never appear verbatim in releasable or withheld.
  const serialized = JSON.stringify(filtered);
  assert.ok(!serialized.includes(secretToken), 'secret token path leaked');
  assert.ok(!serialized.includes('CUSTOM_SECRET_1234'), 'custom secret directory leaked');
  assert.ok(!serialized.includes('vendor/lib/a.js'), 'excluded directory child leaked');
  assert.ok(!serialized.includes('docs/private/a/secret.md'), 'excluded subtree child leaked');

  const reasons = new Map(filtered.withheld.map((item) => [item.path, item.reason]));
  assert.equal(reasons.get('.env.local'), 'excluded');
  assert.equal(reasons.get('certs/server.PEM'), 'excluded');
  assert.equal(reasons.get('docs/private/'), 'excluded');
  assert.equal(reasons.get('src/over-limit.txt'), 'unreadable');
  assert.equal(reasons.get('sub/aux.txt'), 'unreadable');
  assert.equal(reasons.get('sub/trailing.'), 'unreadable');
  assert.equal(reasons.get('link.txt'), 'unreadable');
  assert.equal(reasons.get('submod'), 'unreadable');
  assert.ok(
    filtered.withheld.some(
      (item) => item.path.startsWith('notes/[secret-like name ') && item.reason === 'redacted',
    ),
  );
  assert.ok(
    filtered.withheld.some(
      (item) =>
        item.path.startsWith('dir/[secret-like name ') &&
        item.path.endsWith('/') &&
        item.reason === 'redacted',
    ),
  );
  assert.ok(
    filtered.withheld.some(
      (item) => item.path.startsWith('src/[name not UTF-8 ') && item.reason === 'unreadable',
    ),
  );
  assert.ok(
    filtered.withheld.some(
      (item) =>
        item.path.startsWith('[name not UTF-8 ') &&
        item.path.endsWith('/') &&
        item.reason === 'unreadable',
    ),
  );
});

test('filterTreeMetadata enforces providerExclude and omitted sides without widening release', () => {
  const entries = [entry('src/public.ts', 20), entry('src/internal.ts', 20)];
  const withProvider = filterTreeMetadata(
    entries,
    { ...baseSecurity, providerExclude: ['src/internal.ts'] },
    'candidate',
  );
  assert.deepEqual(
    withProvider.releasable.map((item) => item.path),
    ['src/public.ts'],
  );
  assert.deepEqual(
    withProvider.withheld.map((item) => [item.path, item.reason]),
    [['src/internal.ts', 'excluded']],
  );

  // Side omitted from security.sides withholds every file on that side.
  const baseOnly = filterTreeMetadata(entries, { ...baseSecurity, sides: ['base'] }, 'candidate');
  assert.deepEqual(baseOnly.releasable, []);
  assert.deepEqual(
    baseOnly.withheld.map((item) => [item.path, item.reason]),
    [
      ['src/internal.ts', 'excluded'],
      ['src/public.ts', 'excluded'],
    ],
  );
});

test('filterTreeMetadata rejects empty segments, leading/trailing slashes, ASCII case-folding evasions, and directory-segment secrets without count leaks', () => {
  const mixedEntries = [
    // Valid adjacent counterparts (must pass)
    entry('src/EnvConfig.ts', 0, '100644', oid(1)),
    entry('src/HotKey.ts', 12, '100755', oid(2)),
    entry('src/git-helper.ts', 12, '100644', oid(3)),
    entry('src/ids-helper.ts', 12, '100644', oid(4)),
    // ASCII case-folding evasions & directory-segment exclusions
    entry('.ENV', 12, '100644', oid(5)),
    entry('.Env.Production', 12, '100644', oid(6)),
    entry('.ENV.D/child.ts', 12, '100644', oid(7)),
    entry('ID_RSA/child.ts', 12, '100644', oid(8)),
    entry('foo.KEY/index.ts', 12, '100644', oid(9)),
    entry('SECRETS/sub/a.ts', 12, '100644', oid(10)),
    // Malformed path segments
    entry('a//b.ts', 12, '100644', oid(11)),
    entry('/leading.ts', 12, '100644', oid(12)),
    entry('trailing/', 12, '100644', oid(13)),
    entry('a/../b.ts', 12, '100644', oid(14)),
    entry('a/./b.ts', 12, '100644', oid(15)),
  ];
  const security: SecurityRules = { exclude: ['secrets/**'], secretPatterns: [] };
  const filtered = filterTreeMetadata(mixedEntries, security, 'base');
  assert.deepEqual(
    filtered.releasable.map((item) => [item.path, item.mode, item.bytes]),
    [
      ['src/EnvConfig.ts', '100644', 0],
      ['src/HotKey.ts', '100755', 12],
      ['src/git-helper.ts', '100644', 12],
      ['src/ids-helper.ts', '100644', 12],
    ],
  );
  // Adding 200 more children under an excluded directory changes neither releasable nor withheld count.
  const bloated = [
    ...mixedEntries,
    ...Array.from({ length: 200 }, (_, i) =>
      entry(`SECRETS/sub/extra-${i}.ts`, 12, '100644', oid(100 + i)),
    ),
  ];
  const filteredBloated = filterTreeMetadata(bloated, security, 'base');
  assert.deepEqual(filteredBloated.releasable, filtered.releasable);
  assert.deepEqual(filteredBloated.withheld, filtered.withheld);
});
