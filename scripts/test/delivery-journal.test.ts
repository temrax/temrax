// The journal on a real disk: what damage it repairs and refuses, and that one process writes.
import assert from 'node:assert/strict';
import fs, {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  JOURNAL_FILE,
  openJournal,
  targetFolder,
  withWriterLock,
} from '../delivery-controller/journal.ts';
import { run } from '../delivery-controller/main.ts';
import { handoffOf, PILOT_TARGET, pilotPull } from '../delivery-controller/pilot.ts';
import { memoryStorage } from '../delivery-controller/simulated.ts';

/** More than any process ID that Windows, Linux or macOS gives out. */
const NO_PROCESS = 2 ** 31 - 1;

function stateFor(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-delivery-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const state = join(folder, 'state');
  const file = join(folder, 'handoff.json');
  const target = targetFolder(state, PILOT_TARGET);
  return {
    folder,
    state,
    target,
    journal: join(target, JOURNAL_FILE),
    lock: join(target, 'writer.lock'),
    handOver(pullRequest: number) {
      writeFileSync(file, JSON.stringify(handoffOf(pilotPull(pullRequest), 'worker-1')));
      return command('handoff', '--state', state, '--file', file);
    },
  };
}

function command(...args: string[]): string {
  const lines: string[] = [];
  const code = run(args, (line) => lines.push(line));
  return `${code} ${lines.join('\n')}`;
}

test('a handoff is acknowledged once it is stored, and the acknowledgement grants nothing', (t) => {
  const { state, handOver } = stateFor(t);
  const stored =
    'handoff 711-1 of #711 is stored durably as line 1; this grants no right of admission';
  assert.equal(handOver(711), `0 ${stored}`);
  assert.equal(handOver(711), '0 handoff 711-1 of #711 was stored before; nothing changed');
  assert.match(
    command('status', '--state', state),
    /^0 target 1:refs\/heads\/main\nsteering revision 0\n {2}hold: .*\n {2}wait #711 /u,
  );
});

test('a torn last line is cut off and reported', (t) => {
  const { journal, handOver } = stateFor(t);
  handOver(711);
  const whole = readFileSync(journal, 'utf8');
  appendFileSync(journal, '{"sequence":2,"ev');
  assert.match(handOver(711), /^0 cut off a torn last line of 17 bytes\n/u);
  assert.equal(readFileSync(journal, 'utf8'), whole);
});

test('a handoff found in the journal is synced before it is acknowledged again', (t) => {
  const { handOver } = stateFor(t);
  handOver(711);
  const sync = t.mock.method(fs, 'fsyncSync', () => {
    throw new Error('the disk failed');
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => handOver(711), /the disk failed/u);
    sync.mock.mockImplementation(() => undefined);
    assert.match(handOver(711), /stored before; nothing changed$/u);
    // Windows cannot sync a folder; elsewhere the names of the journal and its folder are synced.
    assert.equal(sync.mock.callCount(), 1 + (process.platform === 'win32' ? 1 : 3));
  } finally {
    sync.mock.restore();
    syncBuiltinESMExports();
  }
});

const written = memoryStorage();
const writer = openJournal(written);
for (const n of [1, 2, 3])
  writer.record({
    id: `e${n}`,
    target: PILOT_TARGET,
    type: 'tip',
    commit: `tip ${n}`,
    reading: n - 1,
  });
const [first, second, third] = written.read().split(/(?<=\n)/u) as [string, string, string];

for (const [code, text] of [
  ['journal_gap', first + third],
  ['journal_duplicate', first + second + second],
  ['journal_unreadable', `${first}{"sequence":2,"ev\n${third}`],
  ['journal_damaged', first + second.replace('tip 2', 'tip 7') + third],
  ['journal_damaged', first + second + third.replace('tip 3', 'tip 7')],
] as const)
  test(`other damage is refused: ${code}`, () => {
    const storage = memoryStorage();
    storage.append(first + second + third);
    assert.equal(openJournal(storage).length, 3);
    storage.cutTo(text);
    assert.throws(() => openJournal(storage), { code });
    assert.equal(storage.read(), text, 'the damaged journal stays as it is');
  });

test('a second writer is refused while the first one holds the target', (t) => {
  const { target, handOver } = stateFor(t);
  withWriterLock(target, () => assert.match(handOver(711), /^2 refused \(second_writer\)/u));
  assert.match(handOver(711), /^0 /u);
  assert.deepEqual(readdirSync(target), [JOURNAL_FILE]);
});

for (const [code, content] of [
  ['lock_left_behind', JSON.stringify({ pid: NO_PROCESS, token: 'gone' })],
  // Nobody can tell whose it is, so it counts as held.
  ['second_writer', ''],
] as const)
  test(`no command removes a lock that is there: ${code}`, (t) => {
    const { state, target, lock, handOver } = stateFor(t);
    mkdirSync(target, { recursive: true });
    writeFileSync(lock, content);
    const about = ['--target', '1:refs/heads/main', '--by', 'owner', '--note', 'host restarted'];
    for (const answer of [handOver(711), command('reconcile', '--state', state, ...about)]) {
      assert.ok(answer.startsWith(`2 refused (${code})`), answer);
      assert.ok(answer.includes(lock), 'the file is named');
    }
    assert.equal(readFileSync(lock, 'utf8'), content);
    rmSync(lock);
    assert.match(handOver(711), /^0 /u);
  });

test('unknown options and a state folder inside a checkout are refused', (t) => {
  const { folder, state } = stateFor(t);
  assert.match(command('status', '--state', state, '--submit'), /^2 refused \(option_unknown\)/u);
  mkdirSync(join(folder, '.git'));
  assert.match(command('status', '--state', state), /^2 refused \(state_in_checkout\)/u);
});
