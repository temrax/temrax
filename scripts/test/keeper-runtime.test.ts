// The setup step of the Windows keeper's runtime: it installs exactly the pinned files or refuses,
// it never repairs or replaces what it finds, and only this step reaches the network. Archives here
// are built by the test's own writer; no test downloads anything.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import {
  download,
  install,
  parseArguments,
  pinnedArchive,
  readZip,
  runtimeProblems,
} from '../keeper-runtime.ts';
import type { Fetcher } from '../keeper-runtime.ts';
import {
  KEEPER_RUNTIME,
  KEEPER_SCRIPT,
} from '../../packages/supervisor/src/windows/runtime-pin.ts';
import type { RuntimePin } from '../../packages/supervisor/src/windows/runtime-pin.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Entry {
  readonly name: string;
  readonly content: Buffer;
  readonly method?: number;
  readonly flags?: number;
}

/** A ZIP archive with one central directory, written field by field from the format. */
function zip(entries: readonly Entry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, content, method = 8, flags = 0 } of entries) {
    const data = method === 8 ? deflateRawSync(content) : content;
    const nameBytes = Buffer.from(name, 'latin1');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(content), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(content), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const files: readonly Entry[] = [
  { name: 'python.exe', content: Buffer.from('MZ an invented interpreter') },
  { name: 'python315._pth', content: Buffer.from('python315.zip\n.\n'), method: 0 },
  { name: 'lib.dll', content: Buffer.alloc(70_000, 7) },
];
const archive = zip(files);

/** A pin for `entries` in `archive`, as the supervisor's pin module states one. */
function pinFor(entries: readonly Entry[], bytes: Buffer): RuntimePin {
  return {
    version: '9.9.9',
    archive: {
      name: 'invented-embed.zip',
      url: 'https://example.invalid/invented-embed.zip',
      sha256: sha256(bytes),
    },
    files: entries
      .map((entry) => ({
        name: entry.name,
        sha256: sha256(entry.content),
        size: entry.content.length,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  };
}
const pin = pinFor(files, archive);

function scratch(t: { after(fn: () => void): void }): string {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-keeper-runtime-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return folder;
}

/** A fetcher that serves `bytes` and counts its calls. */
function serving(bytes: Buffer): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  return Object.assign(
    async (url: string) => {
      calls.push(url);
      return bytes;
    },
    { calls },
  );
}

test('readZip reads stored and deflated entries by name', () => {
  const entries = readZip(archive);
  assert.deepEqual([...entries.keys()].sort(), ['lib.dll', 'python.exe', 'python315._pth']);
  for (const file of files) assert.deepEqual(entries.get(file.name), file.content);
});

test('readZip refuses what the embeddable distribution never holds', () => {
  const plain = { name: 'a.dll', content: Buffer.from('a') };
  const refused: [string, Buffer][] = [
    ['no end record', Buffer.from('not an archive at all, just text')],
    ['an encrypted entry', zip([{ ...plain, flags: 1 }])],
    ['a nested name', zip([{ name: 'Lib/a.py', content: Buffer.from('a') }])],
    ['a back-slashed name', zip([{ name: 'Lib\\a.py', content: Buffer.from('a') }])],
    ['a parent name', zip([{ name: '..', content: Buffer.from('a') }])],
    ['a hidden name', zip([{ name: '.pth', content: Buffer.from('a') }])],
    ['a duplicate name', zip([plain, plain])],
    ['an unknown method', zip([{ ...plain, method: 12 }])],
    ['a truncated archive', archive.subarray(0, archive.length - 30)],
  ];
  for (const [what, bytes] of refused)
    assert.throws(() => readZip(bytes), { message: 'archive-unreadable' }, what);
  const wrongSize = Buffer.from(zip([plain]));
  // The central directory's uncompressed size of the only entry, one byte too large.
  const central = wrongSize.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  wrongSize.writeUInt32LE(2, central + 24);
  assert.throws(() => readZip(wrongSize), { message: 'archive-unreadable' }, 'a wrong size');
});

test('install writes exactly the pinned files once, then leaves them as they are', async (t) => {
  const folder = scratch(t);
  const target = join(folder, 'runtime');
  const cache = join(folder, 'cache');
  const fetcher = serving(archive);
  const first = await install({ target, cache, pin, fetcher });
  assert.deepEqual(first, { state: 'installed', version: '9.9.9', files: 3, bytes: 70_042 });
  assert.deepEqual(fetcher.calls, [pin.archive.url]);
  assert.deepEqual(runtimeProblems(target, pin.files), []);
  assert.deepEqual(readFileSync(join(cache, pin.archive.name)), archive);
  assert.deepEqual(readdirSync(folder).sort(), ['cache', 'runtime'], 'no partial folder stays');
  const second = await install({ target, cache, pin, fetcher });
  assert.equal(second.state, 'present');
  assert.equal(fetcher.calls.length, 1, 'a present runtime needs no archive');
  // A second checkout installs from the cache without the network.
  const other = join(folder, 'other');
  assert.equal((await install({ target: other, cache, pin, fetcher })).state, 'installed');
  assert.equal(fetcher.calls.length, 1);
});

test('only named archive omissions are allowed and none enters the package', async (t) => {
  const folder = scratch(t);
  const omitted = ['_ssl.pyd', 'sqlite3.dll'];
  const extra = omitted.map((name) => ({ name, content: Buffer.from('unused') }));
  const bytes = zip([...files, ...extra]);
  const selected = { ...pinFor(files, bytes), omitted };
  const target = join(folder, 'runtime');
  const result = await install({ target, pin: selected, fetcher: serving(bytes) });
  assert.equal(result.files, files.length);
  assert.equal(
    result.bytes,
    files.reduce((sum, file) => sum + file.content.length, 0),
  );
  assert.deepEqual(readdirSync(target).sort(), files.map((f) => f.name).sort());
  const fetcher = serving(bytes);
  for (const f of files) assert.deepEqual(readFileSync(join(target, f.name)), f.content);
  assert.equal((await install({ target, pin: selected, fetcher })).state, 'present');
  assert.deepEqual(
    runtimeProblems(
      target,
      selected.files.map((f) => (f.name === 'python.exe' ? { ...f, size: f.size + 1 } : f)),
    ),
    ['changed python.exe'],
  );
  const unexpectedFile = join(target, extra[0]!.name);
  writeFileSync(unexpectedFile, extra[0]!.content);
  await assert.rejects(install({ target, pin: selected, fetcher }), /unexpected _ssl\.pyd/u);
  assert.deepEqual(readdirSync(target).sort(), [...files.map((f) => f.name), '_ssl.pyd'].sort());
  for (const f of files) assert.deepEqual(readFileSync(join(target, f.name)), f.content);
  assert.deepEqual(readFileSync(unexpectedFile), extra[0]!.content);
  assert.deepEqual(fetcher.calls, []);
});

test('install without a cache downloads and keeps no archive', async (t) => {
  const folder = scratch(t);
  const target = join(folder, 'runtime');
  assert.equal((await install({ target, pin, fetcher: serving(archive) })).state, 'installed');
  assert.deepEqual(readdirSync(folder), ['runtime']);
});

test('a present folder that differs is refused and left untouched', async (t) => {
  const changes: [string, (target: string) => void, string][] = [
    ['changed', (target) => writeFileSync(join(target, 'lib.dll'), 'other'), 'changed lib.dll'],
    ['extra', (target) => writeFileSync(join(target, 'os.py'), ''), 'unexpected os.py'],
    ['missing', (target) => rmSync(join(target, 'python.exe')), 'missing python.exe'],
    ['folder', (target) => mkdirSync(join(target, 'Lib')), 'unexpected Lib'],
  ];
  for (const [what, change, problem] of changes) {
    const folder = scratch(t);
    const target = join(folder, 'runtime');
    await install({ target, pin, fetcher: serving(archive) });
    change(target);
    const before = readdirSync(target).map((name) => [name, existsSync(join(target, name))]);
    const fetcher = serving(archive);
    await assert.rejects(
      install({ target, pin, fetcher }),
      (error: Error) => error.message.split('\n').includes(problem),
      what,
    );
    assert.deepEqual(
      readdirSync(target).map((name) => [name, existsSync(join(target, name))]),
      before,
      what,
    );
    assert.equal(fetcher.calls.length, 0, what);
  }
  const folder = scratch(t);
  writeFileSync(join(folder, 'runtime'), 'a file in place of the folder');
  await assert.rejects(install({ target: join(folder, 'runtime'), pin }), /not a folder/u);
});

test('an archive with another digest is refused, and a cached one is never replaced', async (t) => {
  const folder = scratch(t);
  const target = join(folder, 'runtime');
  const cache = join(folder, 'cache');
  const other = zip([...files, { name: 'extra.dll', content: Buffer.from('x') }]);
  await assert.rejects(
    install({ target, cache, pin, fetcher: serving(other) }),
    /downloaded archive has digest/u,
  );
  assert.ok(!existsSync(target) && !existsSync(join(cache, pin.archive.name)));
  mkdirSync(cache);
  writeFileSync(join(cache, pin.archive.name), other);
  const fetcher = serving(archive);
  await assert.rejects(install({ target, cache, pin, fetcher }), /cached archive has another/u);
  assert.deepEqual(readFileSync(join(cache, pin.archive.name)), other);
  assert.equal(fetcher.calls.length, 0);
  assert.ok(!existsSync(target));
});

test('an archive whose entries differ from the file pins installs nothing', async (t) => {
  const omitted = { name: '_ssl.pyd', content: Buffer.from('unused') };
  const all = [...files, omitted];
  const wrongList = /archive holds other files than the pins name/u;
  const wrongFile = /archive entry differs from its pin: python\.exe/u;
  const cases: [string, readonly Entry[], RegExp][] = [
    ['an extra entry', [...all, { name: 'extra.dll', content: Buffer.from('x') }], wrongList],
    ['a missing selected entry', all.slice(1), wrongList],
    ['a missing excluded entry', files, wrongList],
    [
      'a changed entry',
      [{ ...files[0]!, content: Buffer.alloc(files[0]!.content.length) }, ...all.slice(1)],
      wrongFile,
    ],
    ['a wrong size', all, wrongFile],
  ];
  for (const [what, entries, reason] of cases) {
    const bytes = zip(entries);
    const expected = pinFor(files, bytes);
    const wrongPin = {
      ...expected,
      omitted: [omitted.name],
      files: expected.files.map((f) =>
        what === 'a wrong size' && f.name === 'python.exe' ? { ...f, size: f.size + 1 } : f,
      ),
    };
    const folder = scratch(t);
    const target = join(folder, 'runtime');
    await assert.rejects(install({ target, pin: wrongPin, fetcher: serving(bytes) }), reason, what);
    assert.deepEqual(readdirSync(folder), [], what + ': nothing written');
  }
});

test('concurrent installs publish one folder and agree on it', async (t) => {
  const folder = scratch(t);
  const target = join(folder, 'runtime');
  const results = await Promise.all(
    [1, 2, 3].map(() => install({ target, pin, fetcher: serving(archive) })),
  );
  assert.ok(results.every((result) => ['installed', 'present'].includes(result.state)));
  assert.ok(results.some((result) => result.state === 'installed'));
  assert.deepEqual(runtimeProblems(target, pin.files), []);
  assert.deepEqual(readdirSync(folder), ['runtime']);
});

test('the repository pins name the embeddable runtime and the committed keeper script', () => {
  const names = KEEPER_RUNTIME.files.map((file) => file.name);
  assert.equal(names.length, 33);
  assert.deepEqual(KEEPER_RUNTIME.omitted, [
    '_hashlib.pyd',
    '_sqlite3.pyd',
    '_ssl.pyd',
    'libcrypto-3.dll',
    'libssl-3.dll',
    'sqlite3.dll',
  ]);
  assert.equal(new Set([...names, ...KEEPER_RUNTIME.omitted]).size, 39);
  // Computed independently from the published 3.15.3 archive, omitting only the six names above.
  assert.equal(
    sha256(Buffer.from(JSON.stringify(KEEPER_RUNTIME.files))),
    'b3c4ca198a1e8c05f5b43789d7e45d2e540bd52c9eacdd027cc4cd42d7edc5b2',
  );
  assert.deepEqual(names, [...new Set(names)].sort(), 'sorted, each name once');
  for (const file of KEEPER_RUNTIME.files) {
    assert.match(file.name, /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/u);
    assert.match(file.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(Number.isSafeInteger(file.size) && file.size > 0);
  }
  for (const needed of [
    'python.exe',
    'python315.dll',
    'python315.zip',
    'python315._pth',
    'LICENSE.txt',
    'python.cat',
  ])
    assert.ok(names.includes(needed), needed);
  for (const needed of ['_ctypes.pyd', 'libffi-8.dll', 'vcruntime140.dll'])
    assert.ok(names.includes(needed), needed);
  const { version, archive: published } = KEEPER_RUNTIME;
  assert.equal(published.name, `python-${version}-embed-amd64.zip`);
  assert.equal(published.url, `https://www.python.org/ftp/python/${version}/${published.name}`);
  assert.equal(version, '3.15.3');
  assert.equal(
    published.sha256,
    '7a81e95e5d28752c0a22b3eb6511738ce22749c78d58785bcd41678477b1be50',
  );
  const script = readFileSync(join(root, 'packages/keeper-win32-x64', KEEPER_SCRIPT.name));
  assert.equal(sha256(script), KEEPER_SCRIPT.sha256, 'the keeper pin follows keeper.py');
  assert.equal(script.length, KEEPER_SCRIPT.size);
});

test('the command takes install with an optional absolute cache folder, nothing else', () => {
  const absolute = resolve(tmpdir(), 'cache');
  assert.deepEqual(parseArguments(['install']), { verb: 'install' });
  assert.deepEqual(parseArguments(['install', '--cache', absolute]), {
    verb: 'install',
    cache: absolute,
  });
  for (const args of [
    [],
    ['fetch'],
    ['install', '--cache'],
    ['install', '--cache', 'relative'],
    ['install', '--cache', absolute + '/../x'],
    ['install', '--from', absolute],
    ['install', '--cache', absolute, 'more'],
  ])
    assert.throws(() => parseArguments(args), /usage/u, args.join(' '));
});

test('download retries twice on broken connections and 5xx, never on 4xx, and keeps digest refusal', async (t) => {
  let mode: 'drop-then-ok' | '503-then-ok' | 'always-502' | '404' | 'wrong-digest' = 'drop-then-ok';
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    if (mode === 'drop-then-ok') {
      if (hits <= 2) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(200);
      res.end(archive);
      return;
    }
    if (mode === '503-then-ok') {
      if (hits <= 2) {
        res.writeHead(503);
        res.end('busy');
        return;
      }
      res.writeHead(200);
      res.end(archive);
      return;
    }
    if (mode === 'always-502') {
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    if (mode === '404') {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    res.writeHead(200);
    res.end(Buffer.from('wrong bytes'));
  });
  await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', () => resolveReady()));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/embed.zip`;

  mode = 'drop-then-ok';
  hits = 0;
  assert.deepEqual(await download(url, 5_000, 0), archive);
  assert.equal(hits, 3);

  mode = '503-then-ok';
  hits = 0;
  assert.deepEqual(await download(url, 5_000, 0), archive);
  assert.equal(hits, 3);

  mode = 'always-502';
  hits = 0;
  await assert.rejects(() => download(url, 5_000, 0), /download failed: HTTP 502/u);
  assert.equal(hits, 3);

  mode = '404';
  hits = 0;
  await assert.rejects(() => download(url, 5_000, 0), /download failed: HTTP 404/u);
  assert.equal(hits, 1);

  mode = 'wrong-digest';
  hits = 0;
  const folder = scratch(t);
  await assert.rejects(
    () =>
      pinnedArchive({ archive: { ...pin.archive, url } }, folder, (targetUrl) =>
        download(targetUrl, 5_000, 0),
      ),
    /downloaded archive has digest /u,
  );
  assert.equal(hits, 1);
});
