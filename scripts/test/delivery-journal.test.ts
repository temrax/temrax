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
  recordNext,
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
  mkdirSync(state);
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

test('a handoff is acknowledged only after its journal and every new name are synced', (t) => {
  const { state, target, journal, handOver } = stateFor(t);
  const opened = new Map<number, string>();
  const synced: string[] = [];
  const { openSync } = fs;
  const opening = t.mock.method(fs, 'openSync', (...given: Parameters<typeof openSync>) => {
    const descriptor = openSync(...given);
    opened.set(descriptor, String(given[0]));
    return descriptor;
  });
  const syncing = t.mock.method(fs, 'fsyncSync', (descriptor: number) => {
    synced.push(opened.get(descriptor)!);
  });
  syncBuiltinESMExports();
  // Windows cannot sync a folder. The state folder itself was there before.
  const names = process.platform === 'win32' ? [] : [target, state];
  try {
    assert.match(handOver(711), /stored durably/u);
    assert.deepEqual(synced.splice(0), [...names, journal, ...names]);
    assert.match(handOver(711), /stored before; nothing changed$/u);
    assert.deepEqual(synced, [journal, ...names]);
    syncing.mock.mockImplementation(() => {
      throw new Error('the disk failed');
    });
    assert.throws(() => handOver(711), /the disk failed/u);
  } finally {
    opening.mock.restore();
    syncing.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a state folder that is not there is refused and not made', (t) => {
  const { folder, state, handOver } = stateFor(t);
  rmSync(state, { recursive: true });
  for (const answer of [handOver(711), command('status', '--state', state)])
    assert.match(answer, /^2 refused \(state_missing\)/u);
  assert.deepEqual(readdirSync(folder), ['handoff.json']);
});

const written = memoryStorage();
const writer = openJournal(written);
for (const session of ['session 1', 'session 2', 'session 3'])
  recordNext(writer, PILOT_TARGET, { type: 'session_authorised', session, role: 'r', by: 'owner' });
const [first, second, third] = written.read().split(/(?<=\n)/u) as [string, string, string];
const changed = (line: string) => line.replace(/session \d/u, 'session 7');

function storing(text: string) {
  const storage = memoryStorage();
  storage.append(text);
  return storage;
}

for (const [name, text] of [
  ['a line is missing', first + third],
  ['a line comes twice', first + second + second],
  ['a line is torn', `${first}{"sequence":2,"ev\n${third}`],
  ['a line in the middle changed', first + changed(second) + third],
  ['the last line changed', first + second + changed(third)],
  ['the last line changed and lost its newline', first + second + changed(third).trimEnd()],
  ['the last newline became something else', `${first + second + third.trimEnd()}X`],
  ['a newline in the middle became something else', `${first + second.trimEnd()}X${third}`],
] as const)
  test(`other damage is refused: ${name}`, () => {
    const storage = storing(text);
    assert.throws(() => openJournal(storage), { code: 'journal_damaged' });
    assert.equal(storage.read(), text, 'the damaged journal stays as it is');
  });

test('a whole last line that only lost its newline is kept and gets it back', () => {
  const storage = storing((first + second + third).trimEnd());
  const { state, cutOff } = openJournal(storage);
  assert.deepEqual([state, cutOff], [writer.state, 0]);
  assert.equal(storage.read(), first + second + third);
});

test('a last line that is torn anywhere before its end is cut off', () => {
  for (const length of [1, 30, third.length - 20, third.length - 2]) {
    const storage = storing(first + second + third.slice(0, length));
    assert.equal(openJournal(storage).cutOff, length);
    assert.equal(storage.read(), first + second);
  }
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
