// A session file is read line by line, so its size has no bound and each reading is the one that
// its whole bytes give.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TelemetryFile } from '@temrax/core/observation';
import {
  antigravityTranscriptSourceFor,
  claudeTranscriptSource,
  codexRolloutSource,
  openRecordFile,
  readTelemetryRecord,
} from '../src/index.ts';
import { eventsOf, fixtureText, gapsOf, kindsOf, observedAt, recordOf } from './support.ts';

const telemetry = { stream: 'operational', observedAt, context: {} } as const;
const conversation = '0f0e0d0c-0b0a-4908-8706-050403020100';
const step = { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' };
const answer = { ...step, step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE' };
const counts = { input_tokens: 200, cache_read_tokens: 3000, output_tokens: 40 };
const steps = [
  { ...step, created_at: '2030-01-02T01:02:03Z', content: 'Invented prompt' },
  { ...answer, created_at: '2030-01-02T01:02:04Z', model: 'gemini-4-neon-high', ...counts },
];
const clients = [
  [claudeTranscriptSource, fixtureText('claude-transcript-2.1.334.jsonl')],
  [codexRolloutSource, fixtureText('codex-rollout-0.171.0.jsonl')],
  [
    antigravityTranscriptSourceFor(conversation),
    steps.map((item) => `${JSON.stringify(item)}\n`).join(''),
  ],
] as const;
type Source = (typeof clients)[number][0];

const reading = (source: Source, record: TelemetryFile | ReturnType<typeof recordOf>) => {
  const outside: (readonly string[])[] = [];
  const lines = readTelemetryRecord(source, record, telemetry, (names) => outside.push(names));
  return { lines, outside };
};
const inPieces = (bytes: Uint8Array, length: number): TelemetryFile => ({
  *pieces() {
    for (let at = 0; at < bytes.length; at += length) yield bytes.subarray(at, at + length);
  },
});
const usages = (lines: readonly string[]) => kindsOf(lines).filter((kind) => kind === 'usage');

test('wherever a piece ends, a session file gives what its whole bytes give', () => {
  for (const [source, text] of clients) {
    const [first, ...rest] = text.trimEnd().split('\n');
    const written = [
      text,
      text.trimEnd(),
      `${text}{"type":"assist`,
      [first, '{"broken":', ...rest, ''].join('\n'),
      [first, '', '"Zeichen: ä, 語, 🙂"', ...rest, ''].join('\r\n'),
      '',
    ];
    for (const record of written.map(recordOf)) {
      const whole = reading(source, record);
      for (const length of [1, 7, 4096])
        assert.deepEqual(reading(source, inPieces(record.bytes, length)), whole);
    }
    assert.ok(usages(reading(source, recordOf(text)).lines).length > 0, source.adapter);
  }
});

test('a blank line keeps its number, so the events after it keep their ids', () => {
  const [source, text] = clients[1];
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const thread = hash('codex-thread\nexample-thread-1');
  const [first, ...rest] = text.split('\n');
  const { lines } = reading(source, recordOf([first, '', ...rest].join('\n')));
  assert.deepEqual(
    eventsOf(lines).flatMap((event) => (event.kind === 'usage' ? [event.eventId] : [])),
    // The counts stand in lines 5 and 9 of the fixture, and now one line later.
    [6, 10].map((line) => hash(`codex-rollout\n${thread}\nusage\nusage\n${line}`)),
  );
});

test('only a line has a bound: a longer one is a counted gap, and the rest of the file counts', () => {
  const encode = (text: string) => new TextEncoder().encode(text);
  const part = new Uint8Array(1024 * 1024).fill(0x78);
  for (const [source, text] of clients) {
    const plain = reading(source, recordOf(text)).lines;
    const file: TelemetryFile = {
      *pieces() {
        yield encode(text);
        // 70 lines with a picture, and one line with nine times as much.
        for (let line = 0; line < 70; line++) {
          yield encode('{"type":"response_item","payload":{"image":"');
          yield part;
          yield encode('"}}\n');
        }
        yield encode('{"type":"response_item","payload":{"image":"');
        for (let count = 0; count < 9; count++) yield part;
        yield encode('"}}\n');
        yield encode('{"type":"response_item"}\n');
      },
    };
    const { lines } = reading(source, file);
    assert.deepEqual(usages(lines), usages(plain));
    const unread = gapsOf(lines).filter((gap) => gap.dimension === 'source');
    assert.deepEqual(
      [unread.map((gap) => [gap.reason, gap.records]), gapsOf(plain)],
      [[['invalid_record', 1]], []],
    );
  }
});

test('a file is read up to the length it had when it was opened', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'telemetry-session-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [source, text] = clients[0];
  const file = join(root, 'example.jsonl');
  writeFileSync(file, text);
  const record = openRecordFile(root, file);
  t.after(() => record.close());
  const before = reading(source, record);
  appendFileSync(file, '{"broken":\n');
  assert.deepEqual(reading(source, record), before);
  assert.deepEqual(before, reading(source, recordOf(text)));
  // The client was in the middle of a character. The lines before it are complete.
  const cut = recordOf(`${text}"ä`).bytes.subarray(0, -1);
  const { lines } = reading(source, { bytes: cut });
  assert.deepEqual(usages(lines), usages(before.lines));
  assert.equal(gapsOf(lines).length, gapsOf(before.lines).length + 1);
});

test('a file with bytes that are no text is one gap, and no line of it is judged', () => {
  for (const [source, text] of clients) {
    const { bytes } = recordOf(`${text}{"broken":\n"?"\n`);
    bytes[bytes.lastIndexOf(0x3f)] = 0xff;
    const { lines, outside } = reading(source, inPieces(bytes, 4096));
    assert.deepEqual(
      gapsOf(lines).map((gap) => [gap.dimension, gap.reason, gap.records]),
      [['source', 'invalid_record', 1]],
    );
    assert.deepEqual([lines.length, outside], [1, []]);
  }
});
