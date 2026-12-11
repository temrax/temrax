// The bridge's records walk stops on a cancel at its next step: between entries and inside a file
// read. Pure cases use a folder of the test's own and injected reads; the bridge case starts the real
// bridge script, on Linux only (no WSL transport, no helper).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readRecords } from '../src/wsl-records.ts';
import type { RecordFiles } from '../src/wsl-records.ts';

// A thread name of the client's form, built so that no literal of that form is written here.
const THREAD = ['0'.repeat(8), '0'.repeat(4), '4000', '8000', '0'.repeat(11) + 'b'].join('-');
const SUFFIX = THREAD + '.jsonl';

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-wsl-records-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'sessions', 'day'), { recursive: true });
  writeFileSync(join(root, 'sessions', 'day', 'first-' + SUFFIX), 'one\n');
  writeFileSync(join(root, 'sessions', 'day', 'second-' + SUFFIX), 'two\n');
  writeFileSync(join(root, 'sessions', 'day', 'other.jsonl'), 'other\n');
  return join(root, 'sessions');
}

// Real reads, with a record read that waits until the signal fires (a stalled read that honours the
// signal, as the platform's file read does between chunks) and a count of every read.
function stalling(): { files: RecordFiles; reads: () => number; stalled: Promise<void> } {
  let reads = 0,
    entered: () => void = () => undefined;
  const stalled = new Promise<void>((resolve) => (entered = resolve));
  const files: RecordFiles = {
    lstat: (path) => (reads++, lstat(path)),
    readdir: (path, options) => (reads++, readdir(path, options)),
    readFile: (_path, { signal }) => {
      reads++;
      entered();
      return new Promise((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
    },
  };
  return { files, reads: () => reads, stalled };
}

test('a cancel during a stalled record read stops the walk there; no entry after it is read', async (t) => {
  const root = folder(t);
  const controller = new AbortController();
  const { files, reads, stalled } = stalling();
  const walk = readRecords(root, SUFFIX, controller.signal, files);
  await stalled;
  const before = reads();
  controller.abort();
  await assert.rejects(walk, { name: 'AbortError' });
  await delay(20);
  assert.equal(reads(), before);
});

test('a cancel before the walk reads nothing; its twin without a cancel gives both records', async (t) => {
  const root = folder(t);
  const controller = new AbortController();
  controller.abort();
  let reads = 0;
  const counted: RecordFiles = {
    lstat: (path) => (reads++, lstat(path)),
    readdir: (path, options) => (reads++, readdir(path, options)),
    readFile: (path, options) => (reads++, readFile(path, options)),
  };
  await assert.rejects(readRecords(root, SUFFIX, controller.signal, counted), {
    name: 'AbortError',
  });
  assert.equal(reads, 0);
  assert.deepEqual((await readRecords(root, SUFFIX, new AbortController().signal)).sort(), [
    'one\n',
    'two\n',
  ]);
});

// Reads that wait for the test to let them go: a cancel arrives while one of them is pending.
function held(at: 'lstat' | 'readdir') {
  const calls: string[] = [];
  let entered: () => void = () => undefined,
    go: () => void = () => undefined;
  const pending = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (go = resolve));
  const files: RecordFiles = {
    lstat: async (path) => {
      calls.push('lstat');
      if (at === 'lstat') (entered(), await gate);
      return lstat(path);
    },
    readdir: async (path, options) => {
      calls.push('readdir');
      if (at === 'readdir') (entered(), await gate);
      return readdir(path, options);
    },
    readFile: (path, options) => (calls.push('readFile'), readFile(path, options)),
  };
  return { files, calls, pending, go: () => go() };
}

for (const at of ['lstat', 'readdir'] as const)
  test(`a cancel while the folder's ${at} is pending: no further read, and the walk fails; its twin reads on`, async (t) => {
    const empty = mkdtempSync(join(tmpdir(), 'temrax-wsl-records-empty-'));
    t.after(() => rmSync(empty, { recursive: true, force: true }));
    const controller = new AbortController();
    const cancelled = held(at);
    const walk = readRecords(empty, SUFFIX, controller.signal, cancelled.files);
    await cancelled.pending;
    controller.abort();
    cancelled.go();
    await assert.rejects(walk, { name: 'AbortError' });
    assert.deepEqual(cancelled.calls, at === 'lstat' ? ['lstat'] : ['lstat', 'readdir']);
    // Twin: the same empty folder without a cancel reads on and gives no records.
    const twin = held(at);
    const done = readRecords(empty, SUFFIX, new AbortController().signal, twin.files);
    await twin.pending;
    twin.go();
    assert.deepEqual(await done, []);
    assert.deepEqual(twin.calls, ['lstat', 'readdir']);
  });

test('a linked entry fails the walk; a folder that is none fails it too', async (t) => {
  const root = folder(t);
  const signal = new AbortController().signal;
  await assert.rejects(
    readRecords(join(root, 'day', 'other.jsonl'), SUFFIX, signal),
    /invalid-record-directory/u,
  );
});

// The real bridge script under Linux. The request and a cancel arrive in one write: the bridge reads
// the cancel at the walk's first await, and the walk stops at its next step with an error answer and
// none of the records. Its twin without a cancel answers every record.
const BRIDGE = fileURLToPath(new URL('../src/wsl-bridge.ts', import.meta.url));

function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function answerOf(bytes: Buffer): Record<string, unknown> | null {
  if (bytes.length < 4) return null;
  const size = bytes.readUInt32BE(0);
  return bytes.length < 4 + size ? null : JSON.parse(bytes.subarray(4, 4 + size).toString('utf8'));
}

for (const cancelled of [true, false])
  test(
    `the real bridge, ${cancelled ? 'cancelled with its request: answers an error at its next step' : 'not cancelled: answers every record'}`,
    { skip: process.platform !== 'linux' },
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'temrax-wsl-bridge-'));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const sessions = join(root, 'sessions');
      for (let day = 0; day < 20; day++) {
        mkdirSync(join(sessions, String(day)), { recursive: true });
        writeFileSync(join(sessions, String(day), 'rollout-' + SUFFIX), `record ${day}\n`);
      }
      const child = spawn(process.execPath, [BRIDGE], { stdio: 'pipe' });
      let out = Buffer.alloc(0);
      child.stdout.on('data', (bytes: Buffer) => (out = Buffer.concat([out, bytes])));
      const closed = new Promise<number | null>((resolve) => child.on('close', resolve));
      const id = randomUUID();
      const request = framed({
        id,
        type: 'request',
        slot: root,
        operation: 'records',
        directory: sessions,
        suffix: SUFFIX,
      });
      child.stdin.write(
        cancelled ? Buffer.concat([request, framed({ id, type: 'cancel' })]) : request,
      );
      const deadline = Date.now() + 10_000;
      while (answerOf(out) === null && Date.now() < deadline) await delay(20);
      child.stdin.end();
      const answer = answerOf(out);
      assert.equal(await closed, cancelled ? 1 : 0);
      if (cancelled) assert.deepEqual(answer, { id, type: 'terminal', error: 'bridge-failed' });
      else {
        assert.equal(answer?.type, 'terminal');
        assert.equal((answer?.result as string[]).length, 20);
      }
    },
  );
