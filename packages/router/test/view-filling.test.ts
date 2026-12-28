import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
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

test('line length is measured in UTF-8 bytes independently of file size', async () => {
  const line = 'é'.repeat(32_768);
  const { streamed } = makeStreamed({}, { exact: line, over: line + 'x' });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.deepEqual(
    view.files.candidate.map((f) => [f.path, f.bytes]),
    [['exact', 65_536]],
  );
  assert.deepEqual(view.omissions, [{ item: 'candidate:over', reason: 'unreadable' }]);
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
  // The raw Git tree mode has no leading zero, unlike the display in ls-tree.
  const directory = (id: string) =>
    createHash('sha256')
      .update(JSON.stringify(['vendor/', '40000', id]))
      .digest('hex');
  assert.deepEqual(viewUnits(view, ['vendor/'], ['vendor/']).judged, [
    { path: 'vendor/', base: directory('a'.repeat(40)), candidate: directory(oid(3)) },
  ]);
  const unchanged = await build(streamed.candidate);
  assert.deepEqual(unchanged.changes, []);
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

test('a refreshed Go import follows incoming module roots unless the author changed them', async () => {
  const file = 'cmd/app.go';
  const manifest = 'lib/go.mod';
  const target = 'lib/model/entity.go';
  const incoming = {
    [manifest]: 'module example.org/app\n',
    [target]: 'package model\n',
    'docs/new.md': 'incoming only',
  };
  const proposed = {
    [file]: 'package main\nimport "example.org/app/model"\n',
    [manifest]: 'module example.org/old\n',
    'lib/model/old.go': 'package model\n',
  };
  const view = await buildView({
    streamed: makeStreamed(incoming, proposed).streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  const imports = (authored: string[]) =>
    viewUnits(view, [file], authored).imports.map((unit) => unit.path);
  assert.deepEqual(imports([file]), [target]);
  assert.deepEqual(imports([file, manifest]), []);
  assert.deepEqual(imports([file, 'lib/model/old.go']), [target, 'lib/model/old.go']);
});

test('explicit language imports retain exactly their local target on both sides', async () => {
  for (const [file, body, target] of [
    ['packages/a/src/app.go', 'package app\nimport "example.org/app/model"\n', 'model/entity.go'],
    ['src/app.go', 'package app\nimport "example.org/app/model"\n', 'model/entity.go'],
    ['src/App.java', 'import app.model.Entity;\n', 'src/main/java/app/model/Entity.java'],
    ['src/App.kt', 'import app.model.Entity\n', 'src/main/kotlin/app/model/Entity.kt'],
    ['src/lib.rs', 'mod entity;\n', 'src/entity.rs'],
  ] as const) {
    const files = { 'go.mod': 'module example.org/app\n', [target]: 'first' };
    const build = (value: string) => {
      const base = { ...files, [target]: value };
      return buildView({
        streamed: makeStreamed(base, { ...base, [file]: body }).streamed,
        base: baseId,
        candidate: candId,
        security: { exclude: [], secretPatterns: [] },
      });
    };
    const units = async (value: string) => viewUnits(await build(value), [file], [file]);
    const original = await units('first');
    assert.deepEqual(
      original.imports.map((unit) => unit.path),
      [target],
      file,
    );
    const next = await units('second');
    assert.deepEqual(next.judged, original.judged);
    assert.notDeepEqual(next.imports, original.imports);
  }
});

test('a streamed blob must match its metadata before classification', async () => {
  const { streamed } = makeStreamed({ 'a.txt': 'x' }, {});
  const entry = streamed.base[0]!;
  const build = (bytes: number, text: string) =>
    buildView({
      streamed: {
        ...streamed,
        base: [{ ...entry, bytes }],
        readBlobs: async () => ({ loaded: new Map([[entry.id, Buffer.from(text)]]) }),
      },
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
  assert.equal((await build(1, 'x')).files.base[0]?.text, 'x');
  await assert.rejects(build(1, 'y'), ViewRefusal);
  await assert.rejects(build(2, 'x'), ViewRefusal);
});

test('the first transfer can include known paths but never guesses an import', async () => {
  const files = {
    'packages/a/src/own.ts': 'own',
    'packages/b/src/imported.ts': 'imported',
    'packages/c/src/other.ts': 'other',
  };
  const { streamed, readCalls } = makeStreamed(files, {
    ...files,
    'packages/a/src/main.ts': "import '@temrax/b';",
  });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  const requested = (name: string) => {
    const entry = streamed.candidate.find((item) => Buffer.from(item.rawPath).toString() === name)!;
    return readCalls.findIndex((ids) => ids.includes(entry.id));
  };
  assert.equal(requested('packages/a/src/main.ts'), 0);
  assert.equal(requested('packages/a/src/own.ts'), 0);
  assert.ok(requested('packages/b/src/imported.ts') > 0);
  assert.equal(requested('packages/c/src/other.ts'), -1);
  assert.deepEqual(
    view.files.base.map((file) => file.path),
    ['packages/a/src/own.ts', 'packages/b/src/imported.ts'],
  );
});

test('shared objects fit in one transfer without losing the checks on their other paths', async () => {
  const cached = '\0'.repeat(MAX_BLOB_BYTES);
  const repeated = 'b' + cached.slice(1);
  const files = { 'a.txt': 'a', 'b.bin': cached, 'c.bin': repeated, 'd.txt': 'd' };
  const { streamed, readCalls } = makeStreamed(files, { ...files, 'added.bin': cached });
  const [first, changed, other, last] = streamed.base;
  // The added file warms one object. Both binary objects have enough aliases
  // to cross the transfer limit if their sizes are counted once per path.
  const aliases = Array.from({ length: 24 }, (_, i) => ({
    ...(i < 12 ? changed! : other!),
    rawPath: Buffer.from(`alias-${i}.bin`),
  }));
  const base = [...aliases.slice(0, 12), first!, ...aliases.slice(12), last!];
  const candidate = [...base, streamed.candidate.at(-1)!];
  const read = (entries: readonly TreeMetadataEntry[]) =>
    buildView({
      streamed: { ...streamed, base, candidate: entries },
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
  const view = await read(candidate);
  assert.deepEqual(
    view.files.base.map((file) => file.path),
    ['a.txt', 'd.txt'],
  );
  assert.deepEqual(view.files.candidate, view.files.base);
  assert.equal(view.omissions.length, 49);
  assert.ok(readCalls.some((ids) => ids.includes(first!.id) && ids.includes(last!.id)));
  assert.equal(readCalls.flat().filter((id) => id === changed!.id).length, 1);
  assert.equal(readCalls.flat().filter((id) => id === other!.id).length, 1);
  const mismatch = { ...aliases[0]!, bytes: MAX_BLOB_BYTES - 1 };
  await assert.rejects(read(candidate.with(0, mismatch)), /inconsistent blob size/u);
});

test('a binary sibling cannot hide a workspace import from narrow selection', async () => {
  for (const binary of [false, true]) {
    const files: Record<string, string> = { 'packages/b/src/y.ts': 'export const y = 1;' };
    if (binary) files['packages/a/src/foo.ts'] = '\0';
    const { streamed } = makeStreamed(files, {
      ...files,
      'packages/a/src/Foo.ts': "import '@temrax/b';",
    });
    const view = await buildView({
      streamed,
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
    assert.equal(
      view.files.base.find((file) => file.path === 'packages/b/src/y.ts')?.text,
      files['packages/b/src/y.ts'],
    );
  }
});

test('binary files do not widen the view when the released workspace still fits', async () => {
  const binary = '\0'.repeat(MAX_BLOB_BYTES);
  const files: Record<string, string> = { 'unrelated.txt': 'outside' };
  for (let i = 0; i < 32; i++) files['packages/a/' + i + '.dat'] = binary;
  const { streamed } = makeStreamed(files, { ...files, 'packages/a/src/a.ts': 'export {};' });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.deepEqual(view.files.base, []);
  assert.deepEqual(
    view.files.candidate.map((file) => file.path),
    ['packages/a/src/a.ts'],
  );
  assert.equal(view.omissions.length, 64);
});

test('a file colliding with a directory cannot select an unrelated workspace', async () => {
  for (const directory of [false, true]) {
    const files: Record<string, string> = { 'packages/b/src/y.ts': 'export const y = 1;' };
    if (directory) files['packages/a/src/foo.ts/x'] = 'readable';
    const { streamed } = makeStreamed(files, {
      ...files,
      'packages/a/src/Foo.ts': "import '@temrax/b';",
    });
    const view = await buildView({
      streamed,
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
    assert.equal(
      view.files.base.some((file) => file.path === 'packages/b/src/y.ts'),
      !directory,
    );
  }
});

test('each shared blob reference must declare the same size during filling', async () => {
  const links = Array.from({ length: 49_999 }, (_, i) => ({
    rawPath: Buffer.from('link-' + i),
    mode: '120000',
    id: oid(5),
    bytes: null,
  }));
  const { streamed } = makeStreamed({ 'a.txt': 'x', 'b.txt': 'x' }, {});
  const read = (bytes: number) =>
    buildView({
      streamed: {
        ...streamed,
        base: [...links, streamed.base[0]!, { ...streamed.base[1]!, bytes }],
      },
      base: baseId,
      candidate: baseId,
      baseOnly: true,
      security: { exclude: [], secretPatterns: [] },
    });
  assert.deepEqual(
    (await read(1)).files.base.map((file) => file.path),
    ['a.txt', 'b.txt'],
  );
  await assert.rejects(read(2), ViewRefusal);
});

test('a project reference affects filling only and preserves the previous approval units', async () => {
  const path = 'App/App.csproj';
  const files = { 'Core/Core.csproj': '<Project />' };
  const { streamed } = makeStreamed(files, {
    ...files,
    [path]: '<ProjectReference Include="../Core/Core.csproj" />',
  });
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: candId,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.deepEqual(viewUnits(view, [path], [path]).imports, []);
});

test('the view fits both independent 50,000-item arrays of a review record', async () => {
  const security = { exclude: [], secretPatterns: [] };
  const links = Array.from({ length: 50_001 }, (_, i) => ({
    rawPath: Buffer.from('link-' + i),
    mode: '120000',
    id: oid(5),
    bytes: null,
  }));
  const read = (count: number) =>
    buildView({
      base: baseId,
      candidate: baseId,
      baseOnly: true,
      security,
      streamed: {
        base: links.slice(0, count),
        candidate: [],
        readBlobs: async () => assert.fail('links have no released body'),
      },
    });
  assert.equal((await read(50_000)).omissions.length, 50_000);
  await assert.rejects(read(50_001), ViewRefusal);

  const before: Record<string, string> = {};
  const after: Record<string, string> = {};
  for (let i = 0; i < 25_000; i++) {
    before['old-' + i] = 'old';
    after['new-' + i] = 'new';
  }
  const replace = () =>
    buildView({
      streamed: makeStreamed(before, after).streamed,
      base: baseId,
      candidate: candId,
      security,
    });
  assert.equal((await replace()).changes.length, 50_000);
  after['extra.txt'] = 'new';
  await assert.rejects(replace(), ViewRefusal);
});

test('base-only QA fills every available entry after an unreadable file', async () => {
  const files: Record<string, string> = { 'a.txt': '\0' };
  for (let i = 0; i < MAX_ENTRIES; i++) files['file-' + i + '.txt'] = 'x';
  const { streamed } = makeStreamed(files, {});
  const view = await buildView({
    streamed,
    base: baseId,
    candidate: baseId,
    baseOnly: true,
    security: { exclude: [], secretPatterns: [] },
  });
  assert.equal(view.files.base.length, MAX_ENTRIES);
  assert.equal(view.listing, undefined);
  assert.deepEqual(view.omissions, [{ item: 'base:a.txt', reason: 'unreadable' }]);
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
  assert.equal(
    readFunctions(view).call('read_file', JSON.stringify({ path: unloadedPath })),
    'refused: not a released file of this side',
  );
  const listing = { ...view.listing, candidate: view.listing.candidate.slice(1) };
  assert.equal(isIntactView({ ...view, listing }), false);
  assert.equal(isIntactView({ ...view, listing, listingDigest: listingDigestOf(listing) }), false);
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

test('a limited view spends the last bytes on imports from either side, then context in order', async () => {
  // Each optional path costs 32 bytes per side. Leave room for one more tier each time.
  const tiers = [
    ['z/before.ts', 'z/after.ts'],
    ['package.json', 'docs/guide.md'],
    ['src/sibling.ts'],
    ['a.txt'],
  ];
  const files: Record<string, string> = {};
  for (const path of [...tiers.flat(), 'a/transitive.ts']) files[path] = ' '.repeat(32);
  files['z/after.ts'] = "import '../a/transitive.ts';".padEnd(32);
  const fill = (count: number) => ('x'.repeat(63) + '\n').repeat(16384).slice(0, count);
  const side = (which: string, count: number) => {
    const source = "import '../z/" + which + ".ts';\n// docs/guide.md\n";
    const result: Record<string, string> = { ...files, 'src/change.ts': source };
    for (let i = 0; i < 32; i++) {
      const size = 1024 * 1024 - (i === 0 ? source.length + count * 32 : 0);
      result['pad/' + i + '.txt'] = which[0] + fill(size - 1);
    }
    return result;
  };
  for (let tier = 1; tier <= tiers.length; tier++) {
    const expected = tiers.slice(0, tier).flat();
    const { streamed } = makeStreamed(
      side('before', expected.length),
      side('after', expected.length),
    );
    const view = await buildView({
      streamed,
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
    for (const name of ['base', 'candidate'] as const) {
      const selected = view.files[name]
        .map((f) => f.path)
        .filter((path) => path !== 'src/change.ts' && !path.startsWith('pad/'));
      assert.deepEqual(selected, [...expected].sort(), name + ' at tier ' + tier);
      assert.deepEqual(
        view.listing?.[name],
        [...tiers.slice(tier).flat(), 'a/transitive.ts'].sort(),
      );
    }
  }
});

test('an unreadable optional file leaves the last slot for the next eligible path', async () => {
  const fill = ('x'.repeat(63) + '\n').repeat(16384);
  for (const readable of [true, false]) {
    const side = (prefix: string) => {
      const files: Record<string, string> = { 'a.txt': readable ? 'a' : '\0', 'b.txt': 'b' };
      // The changed paths leave exactly one byte on each side.
      for (let i = 0; i < 32; i++) {
        files['pad/' + i + '.txt'] = prefix + fill.slice(i === 0 ? 2 : 1);
      }
      return files;
    };
    const { streamed } = makeStreamed(side('x'), side('y'));
    const view = await buildView({
      streamed,
      base: baseId,
      candidate: candId,
      security: { exclude: [], secretPatterns: [] },
    });
    for (const name of ['base', 'candidate'] as const) {
      assert.deepEqual(
        view.files[name].filter((file) => !file.path.startsWith('pad/')).map((file) => file.path),
        [readable ? 'a.txt' : 'b.txt'],
      );
      assert.deepEqual(view.listing?.[name], readable ? ['b.txt'] : undefined);
    }
  }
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
  const before = ('a'.repeat(63) + '\n').repeat(16384);
  const after = ('b'.repeat(63) + '\n').repeat(16384);
  const baseFiles: Record<string, string> = {};
  const candFiles: Record<string, string> = {};
  // 32 changed files of exactly 1 MiB on each side, then one additional byte.
  for (let i = 0; i < 32; i += 1) {
    baseFiles[`c/f-${i}.txt`] = before;
    candFiles[`c/f-${i}.txt`] = after;
  }
  const exact = await buildView({
    streamed: makeStreamed(baseFiles, candFiles).streamed,
    base: baseId,
    candidate: candId,
    security,
  });
  for (const side of [exact.files.base, exact.files.candidate]) {
    assert.equal(side.length, 32);
    assert.equal(
      side.reduce((sum, file) => sum + file.bytes, 0),
      32 * 1024 * 1024,
    );
  }
  assert.equal(exact.listing, undefined);
  // Manifests are read to discover imports even when no optional bytes fit.
  const extras = { 'other.txt': 'x', 'package.json': '\0', 'AGENTS.md': 'private-marker' };
  const optional = await buildView({
    streamed: makeStreamed({ ...baseFiles, ...extras }, { ...candFiles, ...extras }).streamed,
    base: baseId,
    candidate: candId,
    security: { ...security, secretPatterns: ['private-marker'] },
  });
  assert.deepEqual(optional.listing, { base: ['other.txt'], candidate: ['other.txt'] });
  for (const side of ['base', 'candidate']) {
    assert.ok(
      optional.omissions.some(
        (o) => o.item === side + ':package.json' && o.reason === 'unreadable',
      ),
    );
    assert.ok(
      optional.omissions.some((o) => o.item === side + ':AGENTS.md' && o.reason === 'redacted'),
    );
  }
  assert.deepEqual(optional.files, exact.files);
  candFiles['extra.txt'] = 'x';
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
  for (let i = 0; i < 50_000; i += 1) manyChanged[`n/f-${i}.txt`] = 'x';
  const full = await buildView({
    streamed: makeStreamed({}, manyChanged).streamed,
    base: baseId,
    candidate: candId,
    security,
  });
  assert.equal(full.files.candidate.length, 50_000);
  assert.equal(full.listing, undefined);
  manyChanged['n/extra.txt'] = 'x';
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

  // Import scanner rejects path traversal and scans 64 KiB adversarial lines without backtracking (B-18).
  const idx = buildPathIndex(['src/a.ts', 'src/b.py', 'src/c.rs', 'src/d.cs', 'src/e.java']);
  const countLookups = (repetitions: number) => {
    let lookups = 0;
    const counted = {
      ...idx,
      paths: {
        has(candidate: string) {
          lookups += 1;
          return idx.paths.has(candidate);
        },
      } as ReadonlySet<string>,
    };
    const hostile = `${'import '.repeat(repetitions)}"../../../../etc/passwd"\n`;
    for (const file of ['src/a.ts', 'src/b.py', 'src/c.rs', 'src/d.cs', 'src/e.java']) {
      const hits = directImportTargets(file, hostile, counted);
      assert.equal(hits.size, 0, file);
    }
    return lookups;
  };
  const small = countLookups(2000);
  const large = countLookups(4000);
  assert.equal(large, small, `lookup count scaled with adversarial prefix: ${small} -> ${large}`);
  assert.ok(large <= 200, `unexpectedly high lookup count: ${large}`);
});

const security = { exclude: [], secretPatterns: [] };

function limited(base: Record<string, string>, head: Record<string, string>) {
  const block = (' '.repeat(4095) + '\n').repeat(256);
  const pad: Record<string, { bytes: Uint8Array; mode: string }> = {};
  const before: Record<string, string> = {};
  for (let i = 0; i < 32; i++) {
    const path = `pad/${i}`;
    const body = i ? block : block.slice(768);
    before[path] = body;
    pad[path] = { bytes: Buffer.from(body), mode: '100755' };
  }
  return {
    streamed: makeStreamed({ ...before, ...base }, { ...pad, ...head }).streamed,
    padding: Object.keys(pad),
  };
}

test('refresh fills the same workspace or Go target that approval binds', async () => {
  const manifest = 'packages/lib/package.json';
  for (const [file, body, target, metadata] of [
    [
      'app.ts',
      "import '@temrax/lib';",
      (x: string) => `packages/lib/src/${x}.ts`,
      (x: string) => ({ [manifest]: JSON.stringify({ exports: `./src/${x}.ts` }) }),
    ],
    [
      'app.go',
      'package app\nimport _ "example.org/lib"\n',
      (x: string) => `${x}/lib.go`,
      (x: string) => ({ [`${x}/go.mod`]: 'module example.org/lib\n' }),
    ],
  ] as const) {
    const shared = {
      [target('a')]: ' '.repeat(512),
      [target('z')]: ' '.repeat(513),
    };
    const { streamed, padding } = limited(
      { ...shared, ...metadata('a') },
      { ...shared, ...metadata('z'), [file]: body },
    );
    for (const own of [true, false]) {
      const authored = [...padding, file];
      if (own) authored.push(...Object.keys(metadata('a')), ...Object.keys(metadata('z')));
      const input = { streamed, base: baseId, candidate: candId, security, authored };
      const view = await buildView(input);
      const expected = target(own ? 'z' : 'a');
      assert.ok(viewUnits(view, [file], authored).imports.some((u) => u.path === expected));
      for (const side of ['base', 'candidate'] as const)
        assert.ok(
          view.files[side].some((f) => f.path === expected),
          expected,
        );
    }
  }
});

test('Go binds withheld files and retained directories', async () => {
  const file = 'main.go';
  const target = 'generated/api.go';
  const files = { 'go.mod': 'module example.org/app\n', [target]: 'package generated' };
  const caller = 'package main\nimport _ "example.org/app/generated"\n';
  for (const excluded of [target, 'generated']) {
    const imports = async (n: number) => {
      const { streamed } = makeStreamed(
        { ...files, [target]: `package generated\n// ${n}` },
        { ...files, [file]: caller },
      );
      const base = streamed.base.map((e) => (e.mode === '040000' ? { ...e, id: oid(n) } : e));
      const view = await buildView({
        streamed: { ...streamed, base },
        base: baseId,
        candidate: candId,
        security: { exclude: [excluded], secretPatterns: [] },
      });
      return viewUnits(view, [file], [file]).imports;
    };
    const first = await imports(3);
    assert.deepEqual(
      first.map((u) => u.path),
      [excluded === target ? target : 'generated/'],
    );
    assert.notDeepEqual(await imports(4), first);
  }
});

async function checkBinding(file: string, body: string, target: string) {
  const units = async (value: string) => {
    const files = { [target]: value };
    const view = await buildView({
      streamed: makeStreamed(files, { ...files, [file]: body }).streamed,
      base: baseId,
      candidate: candId,
      security,
    });
    return viewUnits(view, [file], [file]);
  };
  const first = await units('first');
  const next = await units('second');
  assert.deepEqual(
    first.imports.map((u) => u.path),
    [target],
    target,
  );
  assert.deepEqual(next.judged, first.judged);
  assert.notDeepEqual(next.imports, first.imports);
}

test('JVM roots take precedence over an outer src directory', async () => {
  for (const [language, ext] of [
    ['java', 'java'],
    ['kotlin', 'kt'],
  ] as const)
    for (const prefix of ['', 'src/']) {
      const root = `${prefix}orders/src/main/${language}/`;
      await checkBinding(
        root + `App.${ext}`,
        'import model.Entity;\n',
        root + `model/Entity.${ext}`,
      );
    }
});

test('Java static imports bind their declaring class', async () => {
  for (const member of ['value', '*'])
    await checkBinding(
      'src/App.java',
      `import static model.Tools.${member};\n`,
      'src/main/java/model/Tools.java',
    );
});

test('nested Rust modules bind their child but ignore listed siblings', async () => {
  const file = 'src/orders.rs';
  const child = 'src/orders/util.rs';
  const sibling = 'src/util.rs';
  const imports = async (a: string, b: string) => {
    const files = {
      'src/lib.rs': 'mod orders;\nmod util;',
      [file]: '',
      [child]: a.padEnd(512),
      [sibling]: b.padEnd(512),
    };
    const { streamed, padding } = limited(files, { ...files, [file]: 'mod util;' });
    const view = await buildView({ streamed, base: baseId, candidate: candId, security });
    for (const side of ['base', 'candidate'] as const)
      assert.deepEqual(view.listing?.[side], [sibling]);
    return viewUnits(view, [file], [...padding, file]).imports;
  };
  const first = await imports('a', 'b');
  assert.deepEqual(
    first.map((u) => u.path),
    [child],
  );
  assert.notDeepEqual(await imports('c', 'b'), first);
  assert.deepEqual(await imports('a', 'c'), first);
});
