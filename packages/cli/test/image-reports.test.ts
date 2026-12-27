import assert from 'node:assert/strict';
import { linkSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { writing, jpeg, webp } from '../../router/test/support/pictures.ts';
import { demands, unmet } from '../src/commands/image-delivery.ts';
import { claim, collectImages } from '../src/commands/image-reports.ts';
import { reportFolder } from '../src/commands/judge.ts';
import { makeHost } from './support/world.ts';
import { hero, pngWithPadding } from './support/image-reports.ts';

test('C3: collection reads only explicit complete claims and regular files in this folder', (t) => {
  const { root } = makeHost(t);
  const folder = join(root, reportFolder('tests'), 'new', 'images');
  mkdirSync(folder, { recursive: true });
  const picture = join(folder, hero.picture);
  const manifest = join(folder, 'case.json');
  const valid = JSON.stringify(hero);
  const read = () => collectImages(root, [{ name: 'tests' }], { exclude: [], secretPatterns: [] });
  const invalid = (name = 'case.json') =>
    assert.throws(read, {
      code: 'image_report_invalid',
      message: 'Check the image report ' + name + '.',
    });
  writeFileSync(join(folder, 'unused.jpg'), 'canary');
  assert.deepEqual(read(), { requests: [], pictures: [] });
  writeFileSync(manifest, valid);
  invalid();
  for (const bytes of [writing, jpeg, webp, pngWithPadding(5242880 - writing.length)]) {
    writeFileSync(picture, bytes);
    const result = read();
    assert.deepEqual(result.pictures, [bytes.toString('base64')]);
    assert.deepEqual(result.requests, [{ ...hero, digest: result.requests[0]!.digest }]);
  }
  for (const bytes of [Buffer.from('GIF89a'), pngWithPadding(5242881 - writing.length)]) {
    writeFileSync(picture, bytes);
    invalid();
  }
  writeFileSync(picture, writing);
  for (const bad of [
    Buffer.from([0xff]),
    'oops',
    '[]',
    '"text"',
    'null',
    valid + '\n' + valid,
    valid.replace('{', '{"id":"other",'),
    ...Object.keys(hero).flatMap((key) =>
      [undefined, '  ', true].map((value) => JSON.stringify({ ...hero, [key]: value })),
    ),
    JSON.stringify({ ...hero, extra: true }),
    ...['../x.png', 'sub/x.png', 'a\\b.png', '..', picture, 'directory'].map((name) =>
      JSON.stringify({ ...hero, picture: name }),
    ),
  ]) {
    mkdirSync(join(folder, 'directory'), { recursive: true });
    writeFileSync(manifest, bad);
    invalid();
  }
  writeFileSync(manifest, valid);
  const duplicate = join(folder, 'second.json');
  writeFileSync(duplicate, valid);
  invalid('second.json');
  unlinkSync(duplicate);
  const outside = join(root, 'outside');
  mkdirSync(outside);
  for (const file of [manifest, picture]) {
    const source = join(outside, file === manifest ? 'case.json' : hero.picture);
    writeFileSync(source, file === manifest ? valid : writing);
    unlinkSync(file);
    linkSync(source, file);
    invalid();
    unlinkSync(file);
    if (process.platform !== 'win32') {
      symlinkSync(source, file);
      invalid();
      unlinkSync(file);
    }
    writeFileSync(file, file === manifest ? valid : writing);
  }
  const other = join(root, reportFolder('other'), 'new');
  mkdirSync(other, { recursive: true });
  symlinkSync(outside, join(other, 'images'), 'junction');
  assert.throws(
    () => collectImages(root, [{ name: 'other' }], { exclude: [], secretPatterns: [] }),
    { code: 'image_report_invalid' },
  );

  // Major 2: a missing images folder (for example when Playwright empties {reports}) means 0 requests.
  const wiped = join(root, reportFolder('wiped'), 'new');
  mkdirSync(wiped, { recursive: true });
  assert.deepEqual(collectImages(root, [{ name: 'wiped' }], { exclude: [], secretPatterns: [] }), {
    requests: [],
    pictures: [],
  });
  // A regular file in place of the images folder is still refused.
  writeFileSync(join(wiped, 'images'), 'not a folder');
  assert.throws(
    () => collectImages(root, [{ name: 'wiped' }], { exclude: [], secretPatterns: [] }),
    { code: 'image_report_invalid' },
  );

  // Gaps 5 & 6: excluded picture name or secret in test claim (plain or Unicode-escaped) is refused.
  const secDir = join(root, reportFolder('sec'), 'new', 'images');
  mkdirSync(secDir, { recursive: true });
  writeFileSync(join(secDir, 'secret-shot.png'), writing);
  writeFileSync(join(secDir, 'excl.json'), JSON.stringify({ ...hero, picture: 'secret-shot.png' }));
  assert.throws(
    () => collectImages(root, [{ name: 'sec' }], { exclude: ['secret-*'], secretPatterns: [] }),
    { code: 'image_report_invalid' },
  );
  unlinkSync(join(secDir, 'excl.json'));
  writeFileSync(join(secDir, hero.picture), writing);
  const escaped = JSON.stringify({ ...hero, expectation: 'TOPSECRET:abc' }).replace(
    'TOPSECRET',
    '\\u0054OPSECRET',
  );
  writeFileSync(join(secDir, 'secret.json'), escaped);
  assert.throws(
    () => collectImages(root, [{ name: 'sec' }], { exclude: [], secretPatterns: ['^TOPSECRET:'] }),
    { code: 'image_report_invalid' },
  );
});

test('Q1 and Q2: only a reserved line demands a check and every field binds', () => {
  const { id, picture, expectation } = hero;
  const claim = { id, picture, expectation };
  const good = 'IMAGE ' + JSON.stringify(claim);
  assert.deepEqual(demands('x ' + good + '\n IMAGE {}\nIMAGES {}\nIMAGE'), []);
  assert.deepEqual(demands(good + '\r\n' + good.replace('"hero"', '"two"')), [
    claim,
    { ...claim, id: 'two' },
  ]);
  for (const text of [
    '[]',
    'null',
    'x',
    '"claim"',
    JSON.stringify(hero),
    JSON.stringify({ ...claim, picture: '../escape' }),
    ...Object.keys(claim).map((k) => JSON.stringify({ ...claim, [k]: undefined })),
    JSON.stringify(claim) + '\n' + good,
  ])
    assert.throws(() => demands('IMAGE ' + text), SyntaxError);
  assert.equal(unmet([claim], [hero]), undefined);
  for (const field of Object.keys(claim))
    assert.equal(unmet([claim], [{ ...hero, [field]: 'other' }]), claim);
  assert.equal(unmet([claim], []), claim);
});

test('trial QA B2: exact 16 KiB request limit, reserved device names, 256/257 batch cap, and cross-command duplicate IDs', (t) => {
  const { root } = makeHost(t);
  const rules = { exclude: [], secretPatterns: [] };

  // 16,384 bytes exact passes; 16,385 bytes refuses.
  const sizeDir = join(root, reportFolder('size'), 'new', 'images');
  mkdirSync(sizeDir, { recursive: true });
  writeFileSync(join(sizeDir, hero.picture), writing);
  const baseJson = JSON.stringify({ ...hero, expectation: '' });
  const exact16k = JSON.stringify({
    ...hero,
    expectation: 'a'.repeat(16384 - Buffer.byteLength(baseJson)),
  });
  assert.equal(Buffer.byteLength(exact16k), 16384);
  writeFileSync(join(sizeDir, 'req.json'), exact16k);
  assert.equal(collectImages(root, [{ name: 'size' }], rules).requests.length, 1);
  writeFileSync(
    join(sizeDir, 'req.json'),
    JSON.stringify({ ...hero, expectation: 'a'.repeat(16385 - Buffer.byteLength(baseJson)) }),
  );
  assert.throws(() => collectImages(root, [{ name: 'size' }], rules), {
    code: 'image_report_invalid',
  });

  // Reserved Windows device picture name (NUL.png) refuses at the parser without touching any device.
  assert.throws(() => claim(JSON.stringify({ ...hero, picture: 'NUL.png' }), true), SyntaxError);
  assert.throws(() => claim(JSON.stringify({ ...hero, picture: 'com1.png' }), true), SyntaxError);
  assert.equal(claim(JSON.stringify({ ...hero, picture: 'NULa.png' }), true).picture, 'NULa.png');
  const devDir = join(root, reportFolder('dev'), 'new', 'images');
  mkdirSync(devDir, { recursive: true });
  writeFileSync(join(devDir, 'req.json'), JSON.stringify({ ...hero, picture: 'NUL.png' }));
  assert.throws(() => collectImages(root, [{ name: 'dev' }], rules), {
    code: 'image_report_invalid',
  });

  // 256 requests on 1 picture pass; 257th refuses.
  const capDir = join(root, reportFolder('cap'), 'new', 'images');
  mkdirSync(capDir, { recursive: true });
  writeFileSync(join(capDir, hero.picture), writing);
  for (let i = 0; i < 256; i++)
    writeFileSync(join(capDir, `r${i}.json`), JSON.stringify({ ...hero, id: `id-${i}` }));
  assert.equal(collectImages(root, [{ name: 'cap' }], rules).requests.length, 256);
  writeFileSync(join(capDir, 'r256.json'), JSON.stringify({ ...hero, id: 'id-256' }));
  assert.throws(() => collectImages(root, [{ name: 'cap' }], rules), {
    code: 'image_report_invalid',
  });

  // Duplicate ID across two distinct commands refuses.
  for (const name of ['cmdA', 'cmdB']) {
    const dir = join(root, reportFolder(name), 'new', 'images');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, hero.picture), writing);
    writeFileSync(join(dir, 'case.json'), JSON.stringify(hero));
  }
  assert.throws(() => collectImages(root, [{ name: 'cmdA' }, { name: 'cmdB' }], rules), {
    code: 'image_report_invalid',
  });
});
