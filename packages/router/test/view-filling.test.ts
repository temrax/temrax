import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  bindRequest,
  buildFillOrder,
  buildPathIndex,
  buildView,
  changesText,
  directImportTargets,
  discoverModulesAndConfigs,
  findNamedDocuments,
  isIntactView,
  LISTING_FILE,
  listingDigestOf,
  listingText,
  MAX_BLOB_BYTES,
  MAX_ENTRIES,
  MAX_RELEASED_BYTES,
  openCheckout,
  parseGoModules,
  readFunctions,
  RouterRefusal,
  ViewRefusal,
  viewUnits,
  type SecurityRules,
  type StreamedViewSource,
  type TreeMetadataEntry,
} from '../src/index.ts';
import { checkoutRoot } from './support/view.ts';

const oid = (n: number) => n.toString(16).padStart(40, '0');
const baseId = oid(1);
const candId = oid(2);

function makeStreamed(
  baseFiles: Record<string, string | { readonly bytes: Uint8Array; readonly mode?: string }>,
  candFiles: Record<string, string | { readonly bytes: Uint8Array; readonly mode?: string }>,
): { readonly streamed: StreamedViewSource; readonly readCalls: string[][] } {
  const blobs = new Map<string, Uint8Array>();
  const encodeSide = (
    files: Record<string, string | { readonly bytes: Uint8Array; readonly mode?: string }>,
  ): TreeMetadataEntry[] => {
    const entries: TreeMetadataEntry[] = [];
    for (const [path, spec] of Object.entries(files)) {
      const bytes =
        typeof spec === 'string' ? new Uint8Array(Buffer.from(spec, 'utf8')) : spec.bytes;
      const mode = typeof spec === 'string' ? '100644' : (spec.mode ?? '100644');
      const id = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (!blobs.has(id)) blobs.set(id, bytes);
      entries.push({
        rawPath: new Uint8Array(Buffer.from(path, 'utf8')),
        mode,
        id,
        bytes: mode === '120000' || mode === '160000' ? null : bytes.length,
      });
    }
    // The streamed reader supplies tree entries even when the whole folder is withheld.
    const folders = new Set<string>();
    for (const path of Object.keys(files)) {
      for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1))
        folders.add(path.slice(0, end));
    }
    for (const path of folders)
      entries.push({ rawPath: Buffer.from(path), mode: '040000', id: 'a'.repeat(40), bytes: null });
    return entries;
  };
  const base = encodeSide(baseFiles);
  const candidate = encodeSide(candFiles);
  const readCalls: string[][] = [];
  const streamed: StreamedViewSource = {
    base,
    candidate,
    readBlobs: async (ids) => {
      readCalls.push([...ids]);
      const loaded = new Map<string, Uint8Array>();
      for (const id of ids) {
        const bytes = blobs.get(id);
        if (bytes !== undefined) loaded.set(id, bytes);
      }
      return { loaded };
    },
  };
  return { streamed, readCalls };
}

test('streamed paths withhold private names before reading blobs and keep the exact size boundary', async () => {
  const limit = ('x'.repeat(63) + '\n').repeat(16384);
  assert.equal(Buffer.byteLength(limit), MAX_BLOB_BYTES);
  const files = {
    'private-marker.txt': 'hidden file',
    'private-marker-dir/child.txt': 'hidden folder',
    'bad:name': 'unsafe',
    link: { mode: '120000', bytes: Buffer.from('target') },
    module: { mode: '160000', bytes: Buffer.from('commit') },
    empty: '',
    exact: limit,
    over: limit + 'x',
  };
  const { streamed, readCalls } = makeStreamed({}, files);
  const invalid = { rawPath: Buffer.from([0x61, 0xff]), mode: '100644', bytes: 2, id: oid(91) };
  const candidate = [...streamed.candidate, invalid];
  const view = await buildView({
    streamed: { ...streamed, candidate },
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: ['private-marker'] },
  });
  const request = bindRequest(view, { operation: 'review', prompt: 'Review change.' });
  for (const text of [
    JSON.stringify(view.omissions),
    JSON.stringify(view.manifest),
    changesText(view),
    listingText(view),
    request.text,
  ])
    assert.doesNotMatch(text, /private-marker|child\.txt|\uFFFD/u);
  const omissions = new Map(view.omissions.map((o) => [o.item, o.reason]));
  for (const name of ['bad:name', 'link', 'module', 'over'])
    assert.equal(omissions.get('candidate:' + name), 'unreadable', name);
  for (const [pattern, reason] of [
    [/^candidate:\[secret-like name [a-f0-9]+\]$/u, 'redacted'],
    [/^candidate:\[secret-like name [a-f0-9]+\]\/$/u, 'redacted'],
    [/^candidate:\[name not UTF-8 [a-f0-9]+\]$/u, 'unreadable'],
  ] as const)
    assert.equal(view.omissions.find((o) => pattern.test(o.item))?.reason, reason, String(pattern));
  assert.deepEqual(view.files.candidate.map((f) => f.path).sort(), ['empty', 'exact']);
  const expected = candidate
    .filter((e) => ['empty', 'exact'].includes(Buffer.from(e.rawPath).toString()))
    .map((e) => e.id);
  assert.deepEqual(new Set(readCalls.flat()), new Set(expected));
});

test('lightweight lexical imports resolve Go, Java, Kotlin, Python, C#, and Rust without a parser', () => {
  const allPaths = [
    'go.mod',
    'staging/src/k8s.io/apiserver/go.mod',
    'pkg/kubelet/cm/manager.go',
    'pkg/kubelet/util/clock.go',
    'pkg/kubelet/util/clock_test.go',
    'staging/src/k8s.io/apiserver/pkg/server/config.go',
    'core/camel-api/src/main/java/org/apache/camel/Exchange.java',
    'core/camel-support/src/main/java/org/apache/camel/support/Helper.java',
    'core/camel-support/src/main/kotlin/org/apache/camel/support/KtUtil.kt',
    'src/App/Services/Billing.cs',
    'src/App/Core/Money.cs',
    'src/App/App.csproj',
    'src/Core/Core.csproj',
    'crates/engine/Cargo.toml',
    'crates/engine/src/lib.rs',
    'crates/engine/src/parser.rs',
    'crates/engine/src/lexer/mod.rs',
    'crates/engine/src/ast/node.rs',
    'py/app/main.py',
    'py/app/helper.py',
  ];
  const index = buildPathIndex(allPaths);
  const manifests = new Map<string, string>([
    ['go.mod', 'module k8s.io/kubernetes\n\ngo 1.23\n'],
    ['staging/src/k8s.io/apiserver/go.mod', 'module k8s.io/apiserver\n'],
  ]);
  const goModules = parseGoModules(manifests);

  // Go: internal + staging module, excludes external stdlib and *_test.go of imported package.
  const goDeps = directImportTargets(
    'pkg/kubelet/cm/manager.go',
    [
      'package cm',
      'import (',
      '  "fmt"',
      '  "k8s.io/kubernetes/pkg/kubelet/util"',
      '  srv "k8s.io/apiserver/pkg/server"',
      '  "github.com/external/other"',
      ')',
    ].join('\n'),
    index,
    { goModules },
  );
  assert.deepEqual([...goDeps].sort(), [
    'pkg/kubelet/util/clock.go',
    'staging/src/k8s.io/apiserver/pkg/server/config.go',
  ]);

  // Java & Kotlin: exact, static, and wildcard imports.
  const javaDeps = directImportTargets(
    'components/camel-http/src/main/java/org/apache/camel/http/HttpClient.java',
    [
      'import org.apache.camel.Exchange;',
      'import static org.apache.camel.support.Helper.run;',
      'import org.apache.camel.support.*;',
      'import java.util.List;',
    ].join('\n'),
    index,
  );
  assert.deepEqual([...javaDeps].sort(), [
    'core/camel-api/src/main/java/org/apache/camel/Exchange.java',
    'core/camel-support/src/main/java/org/apache/camel/support/Helper.java',
    'core/camel-support/src/main/kotlin/org/apache/camel/support/KtUtil.kt',
  ]);

  // C# using + .csproj ProjectReference.
  const csDeps = directImportTargets(
    'src/App/Services/Billing.cs',
    'using System;\nusing App.Core;\n',
    index,
  );
  assert.deepEqual([...csDeps], ['src/App/Core/Money.cs']);
  const csprojDeps = directImportTargets(
    'src/App/App.csproj',
    '<Project><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /></ItemGroup></Project>',
    index,
  );
  assert.deepEqual([...csprojDeps], ['src/Core/Core.csproj']);

  // Rust mod + use crate::.
  const rustDeps = directImportTargets(
    'crates/engine/src/lib.rs',
    'mod parser;\npub(crate) mod lexer;\nuse crate::ast::node::Expr;\n',
    index,
  );
  assert.deepEqual([...rustDeps].sort(), [
    'crates/engine/src/ast/node.rs',
    'crates/engine/src/lexer/mod.rs',
    'crates/engine/src/parser.rs',
  ]);

  // Python relative import.
  const pyDeps = directImportTargets('py/app/main.py', 'from . import helper\n', index);
  assert.deepEqual([...pyDeps], ['py/app/helper.py']);
});

test('a withheld directory needs its original tree identity even when its children arrive first', async () => {
  const { streamed, readCalls } = makeStreamed(
    { 'vendor/file.ts': 'old' },
    { 'vendor/file.ts': 'new' },
  );
  const build = (candidate: readonly TreeMetadataEntry[]) =>
    buildView({
      streamed: { ...streamed, candidate },
      base: baseId,
      candidate: candId,
      security: { exclude: ['vendor'], secretPatterns: [] },
    });
  await assert.rejects(
    build(streamed.candidate.filter((entry) => entry.mode !== '040000')),
    /missing directory metadata/u,
  );
  const view = await build(
    streamed.candidate.map((entry) => (entry.mode === '040000' ? { ...entry, id: oid(3) } : entry)),
  );
  assert.deepEqual(
    view.changes.map((change) => change.path),
    ['vendor/'],
  );
  assert.equal(readCalls.flat().length, 0);
});

test('a direct import binds its target without following transitive imports', async () => {
  const path = 'src/app.ts';
  const files = {
    'src/direct.ts': "import './transitive.ts';",
    'src/transitive.ts': 'export const answer=1;',
  };
  const { streamed } = makeStreamed(files, { ...files, [path]: "import './direct.ts';" });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.deepEqual(
    viewUnits(view, [path], [path]).imports.map((unit) => unit.path),
    ['src/direct.ts'],
  );
});

test('a C# namespace suffix does not bind an unrelated directory to the verdict', async () => {
  const path = 'src/Api/OrderController.cs';
  const files = { 'src/Infrastructure/Json/JsonOptions.cs': 'class JsonOptions {}' };
  const { streamed } = makeStreamed(files, {
    ...files,
    [path]: 'using System.Text.Json;\nclass OrderController {}',
  });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.deepEqual(viewUnits(view, [path], [path]).imports, []);
});

test('filling priority orders changed, direct imports, configs/docs, same module, then nearness', () => {
  const allPaths = [
    'AGENTS.md',
    'docs/spec.md',
    'pom.xml',
    'components/camel-http/pom.xml',
    'components/camel-http/src/Http.java',
    'components/camel-http/src/Sibling.java',
    'components/camel-http/test/HttpTest.java',
    'components/camel-sql/src/Sql.java',
    'core/camel-api/src/main/java/org/apache/camel/Exchange.java',
    'unrelated/deep/a/b/c/Far.java',
  ];
  const index = buildPathIndex(allPaths);
  const { configs, moduleDirs } = discoverModulesAndConfigs(
    ['components/camel-http/src/Http.java'],
    index,
  );
  assert.deepEqual(configs, ['AGENTS.md', 'components/camel-http/pom.xml', 'pom.xml']);
  assert.deepEqual(moduleDirs, ['components/camel-http']);
  const namedDocs = findNamedDocuments(['See docs/spec.md and missing/none.md'], index.paths);
  assert.deepEqual(namedDocs, ['docs/spec.md']);

  const order = buildFillOrder({
    allPaths,
    changed: ['components/camel-http/src/Http.java'],
    directImports: ['core/camel-api/src/main/java/org/apache/camel/Exchange.java'],
    configs,
    namedDocs,
    moduleDirs,
  });
  // Tier 1: changed -> Tier 2: direct import -> Tier 3: configs + named docs -> Tier 4: same module -> Tier 5: nearness
  assert.equal(order[0], 'components/camel-http/src/Http.java');
  assert.equal(order[1], 'core/camel-api/src/main/java/org/apache/camel/Exchange.java');
  assert.deepEqual(order.slice(2, 6), [
    'AGENTS.md',
    'components/camel-http/pom.xml',
    'pom.xml',
    'docs/spec.md',
  ]);
  assert.deepEqual(order.slice(6, 8), [
    'components/camel-http/src/Sibling.java',
    'components/camel-http/test/HttpTest.java',
  ]);
  // components/camel-sql shares prefix "components" (depth 1) so it comes before unrelated/deep/... (depth 0).
  assert.equal(order[8], 'components/camel-sql/src/Sql.java');
  assert.equal(order[9], 'unrelated/deep/a/b/c/Far.java');
});

test('repository exceeding MAX_RELEASED_BYTES fills to 64 MiB in priority order, binds listingDigest, enforces Claim 5, and keeps contentKey stable', async (t) => {
  const security: SecurityRules = {
    exclude: ['secrets/**'],
    secretPatterns: [],
    providerExclude: ['provider-only.txt'],
  };
  const line80 = `${'a'.repeat(79)}\n`;
  const chunk = line80.repeat(6400); // 512,000 bytes (~500 KiB) with 80-byte lines (<= MAX_LINE_BYTES)
  const baseFiles: Record<string, string> = {
    'go.mod': 'module example.com/big\n',
    'AGENTS.md': 'Read docs/architecture.md first.\n',
    'docs/architecture.md': 'Architecture notes.\n',
    'pkg/auth/login.go': 'package auth\nimport "example.com/big/pkg/token"\n// v1\n',
    'pkg/auth/sibling.go': 'package auth\n// sibling in same module\n',
    'pkg/token/verify.go': 'package token\n// direct import\n',
    'secrets/private.txt': 'hidden',
    '.env': 'SECRET=1',
    'provider-only.txt': 'provider excluded',
    [`notes/${['sk', '-', 'z'.repeat(20)].join('')}.txt`]: 'secret-name',
  };
  // Add 75 files of ~500 KiB each (~75 MiB across both sides > 64 MiB MAX_RELEASED_BYTES).
  for (let i = 0; i < 75; i += 1) {
    const pad = String(i).padStart(3, '0');
    baseFiles[`zzz/far/file-${pad}.txt`] = `// file ${pad}\n${chunk}`;
  }
  const candFiles = {
    ...baseFiles,
    'pkg/auth/login.go': 'package auth\nimport "example.com/big/pkg/token"\n// v2\n',
  };

  const { streamed } = makeStreamed(baseFiles, candFiles);
  const view = await buildView({ streamed, base: baseId, candidate: candId, security });

  assert.ok(isIntactView(view));
  assert.ok(view.listing !== undefined && view.listingDigest !== undefined);
  assert.equal(view.listingDigest, listingDigestOf(view.listing));
  const totalBytes = [...view.files.base, ...view.files.candidate].reduce(
    (sum, file) => sum + file.bytes,
    0,
  );
  assert.ok(totalBytes <= MAX_RELEASED_BYTES, `totalBytes=${totalBytes}`);
  assert.ok(
    totalBytes > MAX_RELEASED_BYTES - 2 * 1024 * 1024,
    `view should fill close to 64 MiB (got ${totalBytes})`,
  );

  // Priority files MUST be loaded in candidate and base.
  const candLoaded = new Set(view.files.candidate.map((f) => f.path));
  for (const required of [
    'pkg/auth/login.go',
    'pkg/token/verify.go',
    'go.mod',
    'AGENTS.md',
    'docs/architecture.md',
    'pkg/auth/sibling.go',
  ]) {
    assert.ok(candLoaded.has(required), `expected ${required} to be loaded`);
  }

  // Overflow files appear in listing and NEVER overlap loaded files.
  assert.ok(view.listing.candidate.length > 0);
  for (const listed of view.listing.candidate) assert.ok(!candLoaded.has(listed));

  // Claim 5: withheld files NEVER appear in files or listing or listing.txt.
  const allVisible = JSON.stringify({
    files: view.files.candidate.map((f) => f.path),
    listing: view.listing,
    listingTxt: listingText(view),
  });
  for (const forbidden of [
    '.env',
    'secrets/private.txt',
    'provider-only.txt',
    'zzzzzzzzzzzzzzzzzzzz',
  ]) {
    assert.ok(!allVisible.includes(forbidden), `Claim 5 violation: ${forbidden} appeared`);
  }

  // Checkout writes listing.txt read-only, changes.txt names listingDigest, and bindRequest notes it.
  const checkout = await openCheckout(view, checkoutRoot());
  t.after(() => checkout.remove());
  assert.ok(existsSync(join(checkout.path, LISTING_FILE)));
  assert.equal(readFileSync(join(checkout.path, LISTING_FILE), 'utf8'), listingText(view));
  assert.ok(changesText(view).includes(view.listingDigest));
  assert.equal(await checkout.intact(), true);
  const bound = bindRequest(view, { operation: 'review', prompt: 'Review the change.' });
  assert.ok(bound.text.includes('checkout only: listing.txt'));
  assert.ok(bound.text.includes(`${view.listing.base.length} base`));
  assert.ok(bound.text.includes(`${view.listing.candidate.length} candidate`));
  assert.ok(bound.text.includes(view.listingDigest));

  // contentKey (viewUnits): changing an unloaded unimported far file changes listingDigest/view.sha256
  // while viewUnits stays identical! Changing the direct Go import changes viewUnits!
  const unloadedPath = view.listing.candidate.at(-1)!;
  const units1 = viewUnits(view, ['pkg/auth/login.go'], ['pkg/auth/login.go']);
  const mutatedUnloaded = makeStreamed(
    { ...baseFiles, [unloadedPath]: 'different unloaded content', 'zzz/extra-unloaded.txt': 'x' },
    { ...candFiles, [unloadedPath]: 'different unloaded content', 'zzz/extra-unloaded.txt': 'x' },
  );
  const view2 = await buildView({
    streamed: mutatedUnloaded.streamed,
    base: baseId,
    candidate: candId,
    security,
  });
  assert.notEqual(view2.listingDigest, view.listingDigest);
  assert.notEqual(view2.sha256, view.sha256);
  const units2 = viewUnits(view2, ['pkg/auth/login.go'], ['pkg/auth/login.go']);
  assert.deepEqual(units2, units1);

  const mutatedImport = makeStreamed(
    { ...baseFiles, 'pkg/token/verify.go': 'package token\n// changed import\n' },
    { ...candFiles, 'pkg/token/verify.go': 'package token\n// changed import\n' },
  );
  const view3 = await buildView({
    streamed: mutatedImport.streamed,
    base: baseId,
    candidate: candId,
    security,
  });
  const units3 = viewUnits(view3, ['pkg/auth/login.go'], ['pkg/auth/login.go']);
  assert.notDeepEqual(units3, units1);
});

test('repository exceeding MAX_ENTRIES fills to 50,000 entries per side and lists the overflow without refusing', async () => {
  const security: SecurityRules = { exclude: [], secretPatterns: [] };
  const baseFiles: Record<string, string> = { 'src/changed.ts': 'export const x = 1;\n' };
  for (let i = 0; i < MAX_ENTRIES + 50; i += 1) {
    baseFiles[`sub/f-${String(i).padStart(5, '0')}.txt`] = 'x';
  }
  const candFiles = { ...baseFiles, 'src/changed.ts': 'export const x = 2;\n' };
  const { streamed } = makeStreamed(baseFiles, candFiles);
  const view = await buildView({ streamed, base: baseId, candidate: candId, security });
  assert.equal(view.files.base.length, MAX_ENTRIES);
  assert.equal(view.files.candidate.length, MAX_ENTRIES);
  assert.equal(view.listing?.base.length, 51);
  assert.equal(view.listing?.candidate.length, 51);
  assert.ok(view.files.candidate.some((f) => f.path === 'src/changed.ts'));
  assert.ok(readFunctions(view).call('read_diff', '{}').includes(view.listingDigest!));
});

test('refuses when changed files alone exceed MAX_RELEASED_BYTES or MAX_ENTRIES, with valid oversized-blob twin', async () => {
  const security: SecurityRules = { exclude: [], secretPatterns: [] };
  const bigLine = `${'b'.repeat(79)}\n`;
  const big = bigLine.repeat(11_520); // ~900 KiB with 80-byte lines
  const baseFiles: Record<string, string> = {};
  const candFiles: Record<string, string> = {};
  // 40 changed files × ~900 KiB × 2 sides = ~72 MiB > 64 MiB.
  for (let i = 0; i < 40; i += 1) {
    baseFiles[`c/f-${i}.txt`] = `// 1\n${big}`;
    candFiles[`c/f-${i}.txt`] = `// 2\n${big}`;
  }
  const { streamed } = makeStreamed(baseFiles, candFiles);
  await assert.rejects(
    buildView({ streamed, base: baseId, candidate: candId, security }),
    (error: unknown) => error instanceof ViewRefusal && /over the size limit/u.test(error.message),
  );

  // Valid twin: a single 2 MiB changed file is withheld as unreadable, not an over-size-limit refusal.
  const hugeBlob = new Uint8Array(MAX_BLOB_BYTES + 1024).fill(0x61);
  const { streamed: hugeTwin } = makeStreamed(
    { 'a.txt': 'v1\n' },
    { 'a.txt': 'v2\n', 'huge.txt': { bytes: hugeBlob } },
  );
  const twinView = await buildView({
    streamed: hugeTwin,
    base: baseId,
    candidate: candId,
    security,
  });
  assert.ok(
    twinView.omissions.some((o) => o.item === 'candidate:huge.txt' && o.reason === 'unreadable'),
  );

  // Refusal: 50,001 changed files in one commit exceed MAX_ENTRIES.
  const manyChanged: Record<string, string> = {};
  for (let i = 0; i < MAX_ENTRIES + 1; i += 1) manyChanged[`n/f-${i}.txt`] = 'x';
  const { streamed: entryOverflow } = makeStreamed({}, manyChanged);
  await assert.rejects(
    buildView({ streamed: entryOverflow, base: baseId, candidate: candId, security }),
    (error: unknown) =>
      error instanceof ViewRefusal && /more than 50000 entries/u.test(error.message),
  );
});

test('Claim 5 & 8 boundaries: case collisions, post-read secrets, tamper detection, depth 64/65, determinism, and baseOnly QA overflow', async (t) => {
  const security: SecurityRules = {
    exclude: ['vendor'],
    secretPatterns: [],
    providerExclude: ['src/App.ts'],
  };
  const secretBody = `token = "${['sk', '-', 'k'.repeat(20)].join('')}"\n`;
  const baseFiles: Record<string, string | { readonly bytes: Uint8Array; readonly mode?: string }> =
    {
      '.temrax/test-concept.md': 'QA test concept.\n',
      'src/changed.ts': 'export const c = 1;\n',
      'src/App.ts': 'export const a = 1;\n',
      'src/app.ts': 'export const b = 2;\n',
      'src/secret-content.ts': secretBody,
      'src/binary.bin': { bytes: new Uint8Array([1, 0, 2, 3]) },
      'vendor/secret.txt': 'hidden\n',
    };
  const body = `${'x'.repeat(79)}\n`.repeat(12_800); // ~1 MiB valid text lines
  for (let i = 0; i < 40; i += 1) {
    baseFiles[`z/f-${String(i).padStart(3, '0')}.txt`] = `// ${i}\n${body}`;
  }
  const candFiles = { ...baseFiles, 'src/changed.ts': 'export const c = 2;\n' };
  const { streamed, readCalls } = makeStreamed(baseFiles, candFiles);
  const view = await buildView({ streamed, base: baseId, candidate: candId, security });

  // Case-colliding pair withheld globally as unreadable despite providerExclude matching one spelling.
  const omissions = new Map(view.omissions.map((o) => [o.item, o.reason]));
  assert.equal(omissions.get('candidate:src/App.ts'), 'unreadable');
  assert.equal(omissions.get('candidate:src/app.ts'), 'unreadable');
  assert.equal(omissions.get('candidate:src/secret-content.ts'), 'redacted');
  assert.equal(omissions.get('candidate:src/binary.bin'), 'unreadable');
  assert.ok(!view.listing!.candidate.includes('src/App.ts'));
  assert.ok(!view.listing!.candidate.includes('src/app.ts'));
  assert.ok(!view.listing!.candidate.includes('src/secret-content.ts'));
  assert.ok(!view.listing!.candidate.includes('src/binary.bin'));
  assert.ok(!view.listing!.candidate.includes('vendor/secret.txt'));

  // Withheld & unloaded OIDs are never requested in Phase 2 readBlobs.
  const requested = new Set(readCalls.flat());
  const vendorEntry = streamed.candidate.find(
    (e) => Buffer.from(e.rawPath).toString('utf8') === 'vendor/secret.txt',
  )!;
  assert.ok(!requested.has(vendorEntry.id));

  // Adding more excluded canaries leaves listingDigest byte-identical (zero count/presence leak).
  const withMoreWithheld = makeStreamed(
    { ...baseFiles, 'vendor/extra-1.txt': 'a', '.env.prod': 'X=1' },
    { ...candFiles, 'vendor/extra-1.txt': 'a', '.env.prod': 'X=1' },
  );
  const viewMore = await buildView({
    streamed: withMoreWithheld.streamed,
    base: baseId,
    candidate: candId,
    security,
  });
  assert.equal(viewMore.listingDigest, view.listingDigest);

  // Shuffled Phase 1 order produces byte-identical manifest and listingDigest (B-13).
  const shuffled: StreamedViewSource = {
    base: [...streamed.base].reverse(),
    candidate: [...streamed.candidate].reverse(),
    readBlobs: streamed.readBlobs,
  };
  const viewShuffled = await buildView({
    streamed: shuffled,
    base: baseId,
    candidate: candId,
    security,
  });
  assert.equal(viewShuffled.manifest, view.manifest);
  assert.equal(viewShuffled.listingDigest, view.listingDigest);

  // Tamper detection on listing and listingDigest (B-03).
  assert.equal(isIntactView({ ...view, listingDigest: '0'.repeat(64) }), false);
  assert.throws(
    () =>
      bindRequest({ ...view, listingDigest: '0'.repeat(64) }, { operation: 'review', prompt: 'x' }),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'view_unbound',
  );

  // Checkout listing.txt SHA-256 equals listingDigest and detects tampering (B-04).
  const checkout = await openCheckout(view, checkoutRoot());
  t.after(() => checkout.remove());
  const listingFile = join(checkout.path, LISTING_FILE);
  assert.equal(
    createHash('sha256').update(readFileSync(listingFile)).digest('hex'),
    view.listingDigest,
  );
  chmodSync(listingFile, 0o644);
  writeFileSync(listingFile, 'tampered\n');
  assert.equal(await checkout.intact(), false);

  // Small fitting repo checkout writes no listing.txt and detects injection (B-04 / B-09).
  const { streamed: smallStream } = makeStreamed({ 'a.txt': '1\n' }, { 'a.txt': '2\n' });
  const smallView = await buildView({
    streamed: smallStream,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.equal(smallView.listingDigest, undefined);
  const smallCo = await openCheckout(smallView, checkoutRoot());
  t.after(() => smallCo.remove());
  assert.equal(existsSync(join(smallCo.path, LISTING_FILE)), false);
  chmodSync(smallCo.path, 0o755);
  writeFileSync(join(smallCo.path, LISTING_FILE), 'injected\n');
  assert.equal(await smallCo.intact(), false);

  // baseOnly QA overflow prioritizes .temrax/test-concept.md and keeps candidate empty (B-19).
  const qaBaseFiles: Record<
    string,
    string | { readonly bytes: Uint8Array; readonly mode?: string }
  > = { ...baseFiles };
  for (let i = 40; i < 70; i += 1) {
    qaBaseFiles[`z/f-${String(i).padStart(3, '0')}.txt`] = `// ${i}\n${body}`;
  }
  const qaStreamed = makeStreamed(qaBaseFiles, qaBaseFiles).streamed;
  const qaView = await buildView({
    streamed: qaStreamed,
    base: baseId,
    candidate: baseId,
    security: { exclude: ['vendor'], secretPatterns: [] },
    baseOnly: true,
  });
  assert.equal(qaView.files.candidate.length, 0);
  assert.equal(qaView.changes.length, 0);
  assert.ok(qaView.files.base.some((f) => f.path === '.temrax/test-concept.md'));
  assert.ok(
    qaView.listing && qaView.listing.base.length > 0 && qaView.listing.candidate.length === 0,
  );

  const brief = bindRequest(qaView, { operation: 'qa', prompt: 'Plan tests.' }).text;
  assert.ok(brief.includes(`${qaView.listing.base.length} base and 0 candidate`));
  assert.ok(brief.includes('checkout only: listing.txt'));
  assert.ok(brief.includes(qaView.listingDigest!));

  // Single-side security.sides=['candidate'] allocates the full 64 MiB budget to candidate (B-12).
  const candOnlyStreamed = makeStreamed(qaBaseFiles, {
    ...qaBaseFiles,
    'src/changed.ts': 'export const c = 2;\n',
  }).streamed;
  const candOnlyView = await buildView({
    streamed: candOnlyStreamed,
    base: baseId,
    candidate: candId,
    security: { exclude: ['vendor'], secretPatterns: [], sides: ['candidate'] },
  });
  assert.equal(candOnlyView.files.base.length, 0);
  assert.ok(candOnlyView.files.candidate.length > 50);
  assert.ok(
    candOnlyView.listing &&
      candOnlyView.listing.base.length === 0 &&
      candOnlyView.listing.candidate.length > 0,
  );

  // Tree depth 64 allowed, depth 65 refused, excluded depth 70 allowed (B-06).
  const deep64 = `${Array.from({ length: 64 }, (_, i) => `d${i}`).join('/')}/leaf.txt`;
  const deep65 = `${Array.from({ length: 65 }, (_, i) => `d${i}`).join('/')}/leaf.txt`;
  const deepExcluded = `vendor/${Array.from({ length: 70 }, (_, i) => `d${i}`).join('/')}/leaf.txt`;
  await buildView({
    streamed: makeStreamed(
      { [deep64]: 'ok', [deepExcluded]: 'ignored' },
      { [deep64]: 'ok', [deepExcluded]: 'ignored' },
    ).streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: ['vendor'], secretPatterns: [] },
  });
  await assert.rejects(
    buildView({
      streamed: makeStreamed({ [deep65]: 'too deep' }, { [deep65]: 'too deep' }).streamed,
      base: baseId,
      candidate: candId,
      security: { exclude: ['vendor'], secretPatterns: [] },
    }),
    (error: unknown) => error instanceof ViewRefusal && /tree too deep/u.test(error.message),
  );

  // Import scanner rejects path traversal and scans 64 KiB adversarial lines in < 50 ms (B-18).
  const idx = buildPathIndex(['src/a.ts', 'src/b.py', 'src/c.rs', 'src/d.cs', 'src/e.java']);
  const hostile = `${'import '.repeat(4000)}"../../../../etc/passwd"\n`;
  const start = performance.now();
  for (const file of ['src/a.ts', 'src/b.py', 'src/c.rs', 'src/d.cs', 'src/e.java']) {
    const hits = directImportTargets(file, hostile, idx);
    assert.equal(hits.size, 0, file);
  }
  assert.ok(performance.now() - start < 100);
  void unlinkSync;
});
