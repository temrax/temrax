// Reading outside the declared source location is refused: the operating system resolves the
// root and the file, and only a regular file with one name below the root is read.
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openRecordFile, readRecordFile, TelemetryRecordRefusal } from '../src/index.ts';

function world(t: { after(fn: () => void): void }) {
  const base = mkdtempSync(join(tmpdir(), 'telemetry-location-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'sessions');
  const outside = join(base, 'outside');
  mkdirSync(join(root, 'day'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'day', 'example.jsonl'), '{"example":1}\n');
  writeFileSync(join(outside, 'private.jsonl'), '{"private":1}\n');
  return { base, root, outside };
}

test('a file below the declared root is read within its bound', (t) => {
  const { root } = world(t);
  const record = readRecordFile(root, join(root, 'day', 'example.jsonl'), 1024);
  assert.equal(new TextDecoder().decode(record.bytes), '{"example":1}\n');
  assert.throws(
    () => readRecordFile(root, join(root, 'day', 'example.jsonl'), 4),
    TelemetryRecordRefusal,
  );
});

test('a path outside the root, a folder or a missing file is refused', (t) => {
  const { root, outside } = world(t);
  for (const file of [
    join(outside, 'private.jsonl'),
    join(root, '..', 'outside', 'private.jsonl'),
    join(root, 'day'),
    join(root, 'day', 'missing.jsonl'),
    root,
  ]) {
    assert.throws(() => readRecordFile(root, file, 1024), TelemetryRecordRefusal, file);
    assert.throws(() => openRecordFile(root, file), TelemetryRecordRefusal, file);
  }
});

test('a link that leads outside the root is refused, a hard link too', (t) => {
  const { root, outside } = world(t);
  symlinkSync(outside, join(root, 'linked'), 'junction');
  linkSync(join(outside, 'private.jsonl'), join(root, 'day', 'hard.jsonl'));
  for (const file of [join(root, 'linked', 'private.jsonl'), join(root, 'day', 'hard.jsonl')]) {
    assert.throws(() => readRecordFile(root, file, 1024), TelemetryRecordRefusal);
    assert.throws(() => openRecordFile(root, file), TelemetryRecordRefusal);
  }
});
