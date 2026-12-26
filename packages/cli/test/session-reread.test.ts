import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { openRecordFile } from '@temrax/telemetry';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { git } from './support/observed.ts';
import { makeWorld, MODEL } from './support/world.ts';
import { commit, put } from './support/observe-outcome.ts';

const at = '2026-06-10T10:00:00Z';
function project(t: TestContext) {
  const world = makeWorld(t);
  const base = realpathSync.native(world.root);
  const repository = join(base, 'example'),
    root = join(base, 'reports'),
    claude = join(base, 'projects'),
    codex = join(base, 'codex');
  for (const dir of [root, repository, claude, codex]) mkdirSync(dir, { recursive: true });
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const head = commit(
    repository,
    '2026-01-01T00:00:00Z',
    'temrax.config.json',
    '{"schemaVersion":2}\n',
  );
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  const sessionId = 'b574944e-7ae1-4161-afe1-aa456b63610a';
  const path = join(claude, repository.replace(/[^A-Za-z0-9]/gu, '-'), sessionId + '.jsonl');
  const [question, answer] = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  const from = { sessionId, cwd: repository, timestamp: at };
  const pair = (id: string) =>
    [
      { ...question, ...from },
      { ...answer, ...from, requestId: id, message: { ...answer.message, id, model: MODEL } },
    ]
      .map((v) => JSON.stringify(v))
      .join('\n') + '\n';
  put(path, pair('msg-one'));
  const collect = async () => {
    const args = [
      'observe',
      '--repository',
      repository,
      '--root',
      root,
      '--claude-projects',
      claude,
      '--codex-home',
      codex,
    ];
    assert.equal(await run(args, world.host), 0, world.lines.at(-1));
    return JSON.parse(world.lines.at(-1)!);
  };
  return { collect, path, pair, root, sessionId };
}

test('an unchanged transcript is skipped only after a complete collection', async (t) => {
  const { collect, path, pair, root, sessionId } = project(t);
  const first = await collect();
  assert.equal(first.reusedSessions ?? 0, 0);
  const again = await collect();
  assert.equal(again.reusedSessions, 1);
  assert.equal(again.emitted.written, 0);
  appendFileSync(path, pair('msg-two'));
  const more = await collect();
  assert.equal(more.reusedSessions ?? 0, 0);
  assert.ok(more.emitted.written > 0);
  assert.equal((await collect()).reusedSessions, 1);
  const index = join(
    root,
    readdirSync(root, { recursive: true, encoding: 'utf8' }).find((p) =>
      p.endsWith('session-readings.json'),
    )!,
  );
  const text = readFileSync(index, 'utf8');
  assert.ok(!text.includes(path) && !text.includes(sessionId));
  writeFileSync(index, text.replace(/"checksum":"./u, '"checksum":"!'));
  assert.equal((await collect()).reusedSessions ?? 0, 0);
  assert.equal((await collect()).reusedSessions, 1);
  unlinkSync(index);
  assert.equal((await collect()).reusedSessions ?? 0, 0);
});

test('a lost journal cannot be replaced by a reading index', async (t) => {
  const { collect, root } = project(t);
  const original = await collect();
  assert.equal((await collect()).reusedSessions, 1);
  const journal = readdirSync(root, { recursive: true, encoding: 'utf8' }).find((p) =>
    p.endsWith(join('journal', '0000000000000000.jsonl')),
  );
  assert.ok(journal);
  unlinkSync(join(root, journal));
  const fresh = await collect();
  assert.equal(fresh.reusedSessions ?? 0, 0);
  assert.ok(fresh.emitted.written > 0);
  assert.equal(fresh.journalLines, original.journalLines);
});

test('reading only the beginning of a session does not certify the whole file', (t) => {
  const { path } = project(t);
  appendFileSync(path, Buffer.alloc(2 * 1024 * 1024, 32));
  const record = openRecordFile(dirname(path), path);
  try {
    const stamp = record.stamp();
    assert.ok(stamp);
    const [prefix] = record.pieces();
    assert.ok(prefix && prefix.length < statSync(path).size);
    assert.equal(record.stamp(), null);
    let size = 0;
    for (const bytes of record.pieces()) size += bytes.length;
    assert.equal(size, statSync(path).size);
    assert.equal(record.stamp(), stamp);
  } finally {
    record.close();
  }
});

test('a writer appending during a reading leaves no reusable stamp', (t) => {
  const { path, pair } = project(t);
  const opened = openRecordFile(dirname(path), path);
  try {
    assert.ok(opened.stamp());
    const reading = opened.pieces()[Symbol.iterator]();
    assert.equal(reading.next().done, false);
    appendFileSync(path, pair('msg-more'));
    assert.equal(reading.next().done, true);
    assert.equal(opened.stamp(), null);
  } finally {
    opened.close();
  }
});

test('a rewrite or replacement at the same length and modification time is read again', async (t) => {
  const { collect, path, pair } = project(t);
  const stamp = new Date(at);
  utimesSync(path, stamp, stamp);
  await collect();
  assert.equal((await collect()).reusedSessions, 1);
  const size = statSync(path).size;
  for (const rotate of [false, true]) {
    if (rotate) renameSync(path, path + '.previous');
    writeFileSync(path, pair(rotate ? 'msg-rot' : 'msg-new'));
    utimesSync(path, stamp, stamp);
    assert.equal(statSync(path).size, size);
    const fresh = await collect();
    assert.equal(fresh.reusedSessions ?? 0, 0);
    assert.ok(fresh.emitted.written > 0);
    assert.equal((await collect()).reusedSessions, 1);
  }
});
