// REQ-OBS-002, REQ-OBS-007: the append-only journal on both destinations, its chain, the
// compare-and-swap and the resumption after an interrupted write.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseObserverEvent } from '@temrax/schema/observer-event';
import {
  DestinationConflict,
  entryReader,
  JournalLineRefused,
  journalLines,
  openDestination,
  readJournal,
  streamLayout,
  type JournalDestination,
} from '../src/index.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { sha256 } from '../src/digest.ts';
import { git, intervention, settings, world } from './support/world.ts';

test('only an unknown version requests an update in a private journal', async () => {
  let notices = 0;
  const journal = await readJournal(
    {
      async *lines() {
        yield '{"schemaVersion":4}';
        yield '{"schemaVersion":999}';
        yield '{';
      },
    },
    { account: 'member', onNewerVersion: () => notices++ },
  );
  assert.equal(notices, 1);
  assert.equal(journal.entries.length, 0);
  assert.equal(journal.invalid, 3);
});

const at = '2026-01-02T03:05:00Z';
const events = (count: number) =>
  Array.from({ length: count }, () => parseObserverEvent(JSON.stringify(intervention())));

test('a journal version in the wrong envelope is damaged, not newer', async () => {
  const account = 'member';
  const [ordinary] = journalLines(null, events(1), at, false).lines;
  const [paired] = journalLines(null, events(1), at, false, account).lines;
  const privateEntry = JSON.parse(paired!);
  const mismatched = (version: number) =>
    JSON.stringify({
      ...privateEntry,
      event: { ...privateEntry.event, schemaVersion: version },
    });
  let notices = 0;
  const onNewerVersion = () => notices++;
  const journal = await readJournal(
    {
      async *lines() {
        yield ordinary!;
        yield mismatched(6);
        yield paired!;
      },
    },
    { account, onNewerVersion },
  );
  assert.deepEqual([journal.entries.length, journal.invalid, notices], [1, 2, 0]);
  const read = entryReader(new Map(), onNewerVersion);
  assert.throws(() => read(paired!));
  assert.equal(notices, 0);
  await readJournal(
    {
      async *lines() {
        yield mismatched(999);
      },
    },
    { account, onNewerVersion },
  );
  assert.equal(notices, 1);
});

function destinationOf(root: string, kind: 'file' | 'git-ref'): JournalDestination {
  return openDestination(streamLayout(root, settings(), 'operational'), kind);
}

async function append(destination: JournalDestination, count: number) {
  const read = await readJournal(destination);
  const { lines } = journalLines(read.tip, events(count), at, false);
  await destination.appendAll(lines);
  return lines;
}

for (const kind of ['file', 'git-ref'] as const) {
  test(`${kind}: entries chain from 0 and earlier lines stay byte-identical`, async (t) => {
    const root = world(t);
    const destination = destinationOf(root, kind);
    const first = await append(destination, 2);
    const second = await append(destination, 3);
    const lines: string[] = [];
    for await (const line of destination.lines()) lines.push(line);
    assert.deepEqual(lines, [...first, ...second]);
    const read = await readJournal(destination);
    assert.deepEqual(
      read.entries.map((entry) => entry.sequence),
      [0, 1, 2, 3, 4],
    );
    assert.equal(read.entries[0]!.previous, null);
    for (let index = 1; index < 5; index++)
      assert.equal(read.entries[index]!.previous, sha256(lines[index - 1]!));
    assert.deepEqual(read.tip, { sequence: 4, hash: sha256(lines[4]!) });
    assert.equal(read.invalid + read.outOfChain, 0);
  });

  test(`${kind}: an append without a read, or after the destination moved, writes nothing`, async (t) => {
    const root = world(t);
    const first = destinationOf(root, kind);
    const second = destinationOf(root, kind);
    const { lines } = journalLines(null, events(1), at, false);
    await assert.rejects(first.appendAll(lines), DestinationConflict);
    await readJournal(first);
    await readJournal(second);
    await first.appendAll(lines);
    // The second writer read the same empty state: its append would lose the first one.
    const stale = journalLines(null, events(1), at, false).lines;
    await assert.rejects(second.appendAll(stale), DestinationConflict);
    const after = await readJournal(second);
    assert.equal(after.entries.length, 1);
    const retry = journalLines(after.tip, events(1), at, false).lines;
    await second.appendAll(retry);
    assert.deepEqual(
      (await readJournal(first)).entries.map((entry) => entry.sequence),
      [0, 1],
    );
  });

  test(`${kind}: lines that are not entries are excluded and counted; the chain goes on`, async (t) => {
    const root = world(t);
    const destination = destinationOf(root, kind);
    await append(destination, 1);
    // Lines that no destination writes: put there behind the destination's back.
    inject(root, kind, ['{"not":"an entry"}', '{"schemaVersion":2}']);
    await append(destination, 1);
    const read = await readJournal(destination);
    assert.equal(read.invalid, 2);
    assert.deepEqual(
      read.entries.map((entry) => entry.sequence),
      [0, 1],
    );
    assert.equal(read.outOfChain, 0);
  });

  test(`${kind}: an append of lines that are not entries of the stream, or do not continue each other, writes nothing`, async (t) => {
    const root = world(t);
    const destination = destinationOf(root, kind);
    await append(destination, 1);
    const read = await readJournal(destination);
    const good = journalLines(read.tip, events(2), at, false).lines;
    const evaluation = journalLines(
      read.tip,
      [parseObserverEvent(JSON.stringify(intervention({ stream: 'evaluation' })))],
      at,
      false,
    ).lines;
    for (const lines of [
      ['{"not":"an entry"}'],
      [good[0]!.replace('"schemaVersion":1,', '"schemaVersion":2,')],
      evaluation,
      [good[1]!, good[0]!],
      [good[0]!, good[0]!],
      [`line one${String.fromCharCode(10)}line two`],
    ])
      await assert.rejects(destination.appendAll(lines), JournalLineRefused);
    await destination.appendAll(good);
    assert.deepEqual(
      (await readJournal(destination)).entries.map((entry) => entry.sequence),
      [0, 1, 2],
    );
  });
}

const segmentFolder = (root: string) =>
  join(root, '.temrax', 'observation', 'operational', 'journal');
const segment = (root: string, index: number) =>
  join(segmentFolder(root), `${String(index).padStart(16, '0')}.jsonl`);

// Writes lines past the destination, as a foreign writer would.
function inject(root: string, kind: 'file' | 'git-ref', lines: readonly string[]): void {
  const text = `${lines.join('\n')}\n`;
  if (kind === 'file') {
    const count = readdirSync(segmentFolder(root)).filter((name) => name.endsWith('.jsonl')).length;
    writeFileSync(segment(root, count), text);
    return;
  }
  const ref = 'refs/temrax/observation/operational/journal';
  const run = (args: string[], input?: string) =>
    execFileSync(testGit, args, { cwd: root, input, encoding: 'utf8' }).trim();
  const blob = run(['hash-object', '-w', '--stdin'], text);
  const tree = run(['mktree'], `100644 blob ${blob}\tentries.jsonl\n`);
  const parent = run(['rev-parse', ref]);
  const commit = git(root, 'commit-tree', tree, '-p', parent, '-m', 'toy foreign').trim();
  run(['update-ref', ref, commit, parent]);
}

test('file: one segment per append, published complete; a rewritten or reordered entry breaks the chain', async (t) => {
  const root = world(t, { repository: false });
  const destination = destinationOf(root, 'file');
  const lines = await append(destination, 4);
  await append(destination, 1);
  assert.deepEqual(readdirSync(segmentFolder(root)).sort(), [
    '0000000000000000.jsonl',
    '0000000000000001.jsonl',
  ]);
  const rewritten = lines.map((line, index) =>
    index === 1 ? line.replace('"count":2', '"count":3') : line,
  );
  writeFileSync(segment(root, 0), `${rewritten.join('\n')}\n`);
  const read = await readJournal(destination);
  assert.equal(read.entries.length, 2);
  assert.equal(read.outOfChain, 3);
  const swapped = [lines[0], lines[2], lines[1], lines[3]];
  writeFileSync(segment(root, 0), `${swapped.join('\n')}\n`);
  const again = await readJournal(destination);
  assert.equal(again.entries.length, 1);
  assert.equal(again.outOfChain, 4);
});

test('file: a writer that read an older state can never publish at a taken place', async (t) => {
  const root = world(t, { repository: false });
  const late = destinationOf(root, 'file');
  const early = destinationOf(root, 'file');
  await append(late, 1);
  const stale = await readJournal(late);
  const staleLines = journalLines(stale.tip, events(1), at, false).lines;
  // Another writer (after a lock takeover, say) publishes the next segment first.
  await append(early, 1);
  await assert.rejects(late.appendAll(staleLines), DestinationConflict);
  const read = await readJournal(early);
  assert.deepEqual(
    read.entries.map((entry) => entry.sequence),
    [0, 1],
  );
  assert.equal(read.outOfChain, 0);
  assert.deepEqual(
    readdirSync(segmentFolder(root)).filter((name) => name.startsWith('.')),
    [],
  );
});

test('file: a writer stopped before publishing leaves only a temporary file, never read and removed when old', async (t) => {
  const root = world(t, { repository: false });
  const destination = destinationOf(root, 'file');
  await append(destination, 1);
  const tip = (await readJournal(destination)).tip;
  const next = journalLines(tip, events(1), at, false).lines[0]!;
  const temporary = join(segmentFolder(root), `.${'ab'.repeat(16)}.tmp`);
  writeFileSync(temporary, `${next}\n`);
  assert.equal((await readJournal(destination)).entries.length, 1);
  assert.deepEqual(await destination.resume(), { torn: false });
  assert.ok(existsSync(temporary), 'a fresh temporary file may belong to a running writer');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(temporary, old, old);
  await destination.resume();
  assert.equal(existsSync(temporary), false);
  await readJournal(destination);
  await destination.appendAll([next]);
  assert.equal((await readJournal(destination)).entries.length, 2);
});

test('file: a missing segment breaks the journal; a last line without a line feed is excluded', async (t) => {
  const root = world(t, { repository: false });
  const destination = destinationOf(root, 'file');
  await append(destination, 1);
  const tip = (await readJournal(destination)).tip;
  const next = journalLines(tip, events(1), at, false).lines[0]!;
  writeFileSync(segment(root, 1), next);
  const read = await readJournal(destination);
  assert.deepEqual([read.entries.length, read.invalid], [1, 1]);
  writeFileSync(segment(root, 3), `${next}\n`);
  await assert.rejects(readJournal(destination), /destination_broken: segment_missing/u);
});

test('git-ref: only the journal ref moves; HEAD, branches, index and working tree stay', async (t) => {
  const root = world(t);
  const before = {
    head: git(root, 'rev-parse', 'HEAD'),
    symbolic: git(root, 'symbolic-ref', 'HEAD'),
    branches: git(root, 'for-each-ref', 'refs/heads'),
    status: git(root, 'status', '--porcelain', '--ignored'),
    index: git(root, 'ls-files', '--stage'),
  };
  const destination = destinationOf(root, 'git-ref');
  await append(destination, 3);
  await append(destination, 2);
  assert.deepEqual(
    {
      head: git(root, 'rev-parse', 'HEAD'),
      symbolic: git(root, 'symbolic-ref', 'HEAD'),
      branches: git(root, 'for-each-ref', 'refs/heads'),
      status: git(root, 'status', '--porcelain', '--ignored'),
      index: git(root, 'ls-files', '--stage'),
    },
    before,
  );
  const refs = git(root, 'for-each-ref', '--format=%(refname)').trim().split('\n');
  assert.deepEqual(refs.sort(), [
    'refs/heads/toy-main',
    'refs/temrax/observation/operational/journal',
  ]);
  // One commit per append, linear, each tree holding only the entries blob.
  const history = git(root, 'rev-list', '--parents', 'refs/temrax/observation/operational/journal')
    .trim()
    .split('\n');
  assert.equal(history.length, 2);
  assert.equal(
    git(root, 'ls-tree', '--name-only', 'refs/temrax/observation/operational/journal').trim(),
    'entries.jsonl',
  );
});

test('git-ref: the repository hooks never run on an append', async (t) => {
  const root = world(t);
  const marker = join(root, 'hook-ran');
  const hooks = join(root, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  const hook = join(hooks, 'reference-transaction');
  writeFileSync(hook, `#!/bin/sh\necho ran >> "${marker.replaceAll('\\', '/')}"\n`, {
    mode: 0o755,
  });
  // The hook works: an ordinary ref update runs it.
  git(root, 'update-ref', 'refs/toy/probe', git(root, 'rev-parse', 'HEAD').trim());
  assert.ok(existsSync(marker), 'the probe hook must run for an ordinary update');
  rmSync(marker);
  const destination = destinationOf(root, 'git-ref');
  await append(destination, 2);
  await append(destination, 1);
  assert.equal(existsSync(marker), false);
  assert.equal((await readJournal(destination)).entries.length, 3);
});

test('git-ref: a symbolic journal ref is refused and its target never moves', async (t) => {
  const root = world(t);
  const ref = 'refs/temrax/observation/operational/journal';
  git(root, 'symbolic-ref', ref, 'refs/heads/toy-main');
  const branch = git(root, 'rev-parse', 'refs/heads/toy-main');
  const destination = destinationOf(root, 'git-ref');
  await assert.rejects(readJournal(destination), /destination_broken: ref_symbolic/u);
  await assert.rejects(
    destination.appendAll(journalLines(null, events(1), at, false).lines),
    DestinationConflict,
  );
  assert.equal(git(root, 'rev-parse', 'refs/heads/toy-main'), branch);
  assert.equal(git(root, 'symbolic-ref', 'HEAD').trim(), 'refs/heads/toy-main');
});

test('git-ref: a history that is not linear is refused as broken', async (t) => {
  const root = world(t);
  const destination = destinationOf(root, 'git-ref');
  await append(destination, 1);
  const ref = 'refs/temrax/observation/operational/journal';
  const tip = git(root, 'rev-parse', ref).trim();
  const tree = git(root, 'rev-parse', `${ref}^{tree}`).trim();
  const merge = git(
    root,
    'commit-tree',
    tree,
    '-p',
    tip,
    '-p',
    git(root, 'rev-parse', 'HEAD').trim(),
    '-m',
    'toy merge',
  ).trim();
  git(root, 'update-ref', ref, merge);
  await assert.rejects(readJournal(destination), /destination_broken/u);
});

test('git-ref: objects of an append whose ref never moved stay unreachable; the next append continues the tip', async (t) => {
  const root = world(t);
  const destination = destinationOf(root, 'git-ref');
  const first = await append(destination, 1);
  // A second writer moves the tip after our read: our objects are written, the ref refuses.
  await readJournal(destination);
  const other = destinationOf(root, 'git-ref');
  const winner = await append(other, 1);
  await assert.rejects(
    destination.appendAll(journalLines(null, events(1), at, false).lines),
    DestinationConflict,
  );
  const read = await readJournal(destination);
  const lines: string[] = [];
  for await (const line of destination.lines()) lines.push(line);
  assert.deepEqual(lines, [...first, ...winner]);
  assert.equal(read.entries.length, 2);
});

test('the recorded version 1 lines still form the same chain with the same event values', async () => {
  const text = readFileSync(new URL('./fixtures/recorded-journal.jsonl', import.meta.url), 'utf8');
  const lines = text.trimEnd().split('\n');
  const journal = await readJournal({
    async *lines() {
      yield* lines;
    },
  });
  assert.equal(lines.length, 24);
  assert.deepEqual([journal.invalid, journal.outOfChain], [0, 0]);
  assert.deepEqual(
    journal.entries,
    lines.map((line) => JSON.parse(line)),
  );
});
