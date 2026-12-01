import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CoreRefusal,
  decodeExternalFormat,
  readResultFile,
  readResultMessage,
} from '../src/index.ts';

const supported =
  '{"schemaVersion":1,"job":"toy-cloud","operation":"review","route":"api-first","status":"blocked","binding":null,"attempts":[],"cause":"fixture_stop"}';
const cases = [
  ['{', 'invalid_json'],
  ['{"schemaVersion":1}', 'invalid_document'],
  [supported.replace('"schemaVersion":1', '"schemaVersion":2'), 'unsupported_version'],
  [
    supported.replace('"schemaVersion":1', '"schemaVersion":1.000000000000000000001'),
    'invalid_document',
  ],
] as const;

test('claim 8 message boundary rejects invalid and unknown versions beside its valid twin', () => {
  assert.equal(readResultMessage(supported).job, 'toy-cloud');
  for (const [text, code] of cases) assert.throws(() => readResultMessage(text), { code });
});

test('claim 8 native file boundary rejects invalid and unknown versions beside its valid twin', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-result-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'result.json');
  writeFileSync(path, supported);
  assert.deepEqual(await readResultFile(path), readResultMessage(supported));
  for (const [text, code] of cases) {
    writeFileSync(path, text);
    await assert.rejects(readResultFile(path), { code });
  }
  await assert.rejects(readResultFile(join(root, 'missing.json')), { code: 'file_read_failed' });
});

test('file bytes are strict UTF-8 and a BOM is refused rather than silently normalized', async () => {
  const valid = new TextEncoder().encode(supported);
  assert.equal((await readResultFile('fixture', async () => valid)).job, 'toy-cloud');
  const invalid = Buffer.concat([
    Buffer.from(supported.slice(0, -2)),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  for (const bytes of [invalid, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid])])
    await assert.rejects(
      readResultFile('fixture', async () => bytes),
      { code: 'invalid_encoding' },
    );
  await assert.rejects(
    readResultFile('fixture', async () => {
      throw new Error('unreported detail');
    }),
    { code: 'file_read_failed', message: 'file_read_failed' },
  );
});

test('old version-stamped result examples remain accepted at both core readers', async () => {
  for (const name of ['review', 'qa', 'role', 'refusal']) {
    const bytes = readFileSync(
      new URL(`../../schema/test/fixtures/v1/${name}.json`, import.meta.url),
    );
    assert.deepEqual(
      await readResultFile('recorded', async () => bytes),
      readResultMessage(bytes.toString('utf8')),
    );
  }
});

test('external observations use exact versions and the registered schema still checks the artifact', () => {
  let calls = 0;
  const formats = [
    {
      version: 'toy-1.0',
      decode: (text: string) => {
        calls++;
        return readResultMessage(text);
      },
    },
  ];
  assert.equal(decodeExternalFormat({ version: 'toy-1.0' }, supported, formats).job, 'toy-cloud');
  for (const version of ['toy-1', 'toy-1.0.0', 'toy-2.0', ''])
    assert.throws(() => decodeExternalFormat({ version }, supported, formats), {
      code: 'unsupported_external_version',
    });
  assert.equal(calls, 1);
  for (const [text, code] of cases)
    assert.throws(() => decodeExternalFormat({ version: 'toy-1.0' }, text, formats), { code });
  assert.ok(new CoreRefusal('unsupported_external_version') instanceof Error);
});
