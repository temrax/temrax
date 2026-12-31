// What the gate removes of the checkouts an ended gate left, and what it leaves alone. The folders
// are invented and lie in the test's own temporary directory; whether a maker lives is planted.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DEAD_AFTER_MS,
  forgetMaker,
  newCheckout,
  noteMaker,
  removeDeadCheckouts,
  type Makers,
} from '../src/gate-checkouts.ts';

const NOW = Date.UTC(2026, 0, 10);
const MINUTE = 60_000;
const ENDED = { pid: 4001, created: 'ended' };
const LIVING = { pid: 4002, created: 'living' };

/** A probe that knows two invented processes and nothing of any other. */
const probe: NonNullable<Makers> = {
  current: () => LIVING,
  state: ({ pid, created }) =>
    pid === ENDED.pid && created === ENDED.created
      ? 'ended'
      : pid === LIVING.pid && created === LIVING.created
        ? 'living'
        : 'unknown',
};

function parentOf(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-gate-checkouts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = join(root, 'checkouts');
  mkdirSync(parent);
  return parent;
}

/** A folder as Git's worktree leaves it, of the given age, with the given note beside it. */
function checkout(parent: string, name: string, ageMs: number, note?: string): string {
  const folder = join(parent, name);
  mkdirSync(folder);
  writeFileSync(join(folder, '.git'), 'gitdir: /invented/repository/worktrees/' + name + '\n');
  writeFileSync(join(folder, 'file.txt'), 'content\n');
  aged(folder, ageMs);
  if (note !== undefined) writeFileSync(folder + '.maker', note);
  return folder;
}

function aged(path: string, ageMs: number): void {
  const at = new Date(NOW - ageMs);
  utimesSync(path, at, at);
}

test('a checkout whose maker is proven ended goes with its note, even one minute old', (t) => {
  const parent = parentOf(t);
  checkout(parent, 'merge-aaaaaa', MINUTE, JSON.stringify(ENDED));
  checkout(parent, 'recheck-aaaaaa', MINUTE, JSON.stringify(ENDED));
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), []);
});

test('a network pointer needs no remote lock lookup and a living maker stays protected', (t) => {
  const parent = parentOf(t);
  for (const [name, owner, prefix] of [
    ['merge-dead01', ENDED, '//'],
    ['merge-dead02', ENDED, '\\\\'],
    ['merge-live01', LIVING, '//'],
  ] as const) {
    const folder = checkout(parent, name, 2 * DEAD_AFTER_MS, JSON.stringify(owner));
    writeFileSync(
      join(folder, '.git'),
      'gitdir: ' + prefix + 'example.invalid/share/worktrees/' + name + '\n',
    );
  }
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent).sort(), ['merge-live01', 'merge-live01.maker']);
});

test('a checkout whose maker lives stays at any age', (t) => {
  const parent = parentOf(t);
  checkout(parent, 'merge-bbbbbb', 3 * DEAD_AFTER_MS, JSON.stringify(LIVING));
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), ['merge-bbbbbb', 'merge-bbbbbb.maker']);
  assert.equal(readFileSync(join(parent, 'merge-bbbbbb', 'file.txt'), 'utf8'), 'content\n');
  assert.equal(
    readFileSync(join(parent, 'merge-bbbbbb', '.git'), 'utf8'),
    'gitdir: /invented/repository/worktrees/merge-bbbbbb\n',
  );
});

test('where no note proves anything the day decides, to the minute', (t) => {
  const parent = parentOf(t);
  checkout(parent, 'merge-old001', DEAD_AFTER_MS + MINUTE);
  checkout(parent, 'merge-young1', DEAD_AFTER_MS - MINUTE);
  checkout(parent, 'merge-old002', DEAD_AFTER_MS + MINUTE, 'no record');
  checkout(parent, 'merge-young2', DEAD_AFTER_MS - MINUTE, JSON.stringify({ pid: 'x' }));
  // Valid ended PID with missing `created` field alone proves nothing -> age decides (LC-3).
  checkout(parent, 'merge-young5', DEAD_AFTER_MS - MINUTE, JSON.stringify({ pid: ENDED.pid }));
  checkout(
    parent,
    'merge-young3',
    DEAD_AFTER_MS - MINUTE,
    JSON.stringify({ pid: 9, created: 'other' }),
  );
  checkout(parent, 'merge-old003', DEAD_AFTER_MS + MINUTE, JSON.stringify({ pid: 'x' }));
  checkout(
    parent,
    'merge-old004',
    DEAD_AFTER_MS + MINUTE,
    JSON.stringify({ pid: 9, created: 'other' }),
  );
  checkout(parent, 'recheck-old005', DEAD_AFTER_MS + MINUTE);
  // The note of an ended maker with one field more is another form: it proves nothing.
  const more = JSON.stringify({ ...ENDED, version: 2 });
  checkout(parent, 'merge-young4', DEAD_AFTER_MS - MINUTE, more);
  checkout(parent, 'merge-old006', DEAD_AFTER_MS + MINUTE, more);
  // Exact 1-day boundaries: -1 ms and exact 24h stay untouched; +1 ms past removes.
  checkout(parent, 'merge-under1', DEAD_AFTER_MS - 1);
  checkout(parent, 'merge-exact1', DEAD_AFTER_MS);
  checkout(parent, 'merge-over01', DEAD_AFTER_MS + 1);
  // A symlinked maker note is ignored so it cannot spoof an ended process at a young age.
  const outsideEnded = join(parent, '..', 'ended-note.json');
  writeFileSync(outsideEnded, JSON.stringify(ENDED));
  const symCheckout = checkout(parent, 'merge-symlnk', MINUTE);
  symlinkSync(outsideEnded, symCheckout + '.maker');
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), [
    'merge-exact1',
    'merge-symlnk',
    'merge-symlnk.maker',
    'merge-under1',
    'merge-young1',
    'merge-young2',
    'merge-young2.maker',
    'merge-young3',
    'merge-young3.maker',
    'merge-young4',
    'merge-young4.maker',
    'merge-young5',
    'merge-young5.maker',
  ]);
});

test('a host that cannot say who lives leaves a note unread: the day decides', (t) => {
  const parent = parentOf(t);
  checkout(parent, 'merge-cccccc', MINUTE, JSON.stringify(ENDED));
  checkout(parent, 'merge-dddddd', DEAD_AFTER_MS + MINUTE, JSON.stringify(LIVING));
  removeDeadCheckouts(parent, null, NOW);
  assert.deepEqual(readdirSync(parent), ['merge-cccccc', 'merge-cccccc.maker']);
});

test('a link of a checkout name is removed as a link: what it points to stays whole', (t) => {
  const parent = parentOf(t);
  const elsewhere = join(parent, '..', 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, '.git'), 'gitdir: /invented/repository/worktrees/elsewhere\n');
  writeFileSync(join(elsewhere, 'kept.txt'), 'kept\n');
  const link = join(parent, 'merge-linked');
  symlinkSync(elsewhere, link, 'junction');
  removeDeadCheckouts(parent, probe, Date.now() + 2 * DEAD_AFTER_MS);
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(readdirSync(elsewhere), ['.git', 'kept.txt']);
});

async function holdFolderOpen(cwd: string) {
  const child = spawn(
    process.execPath,
    ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 60_000);'],
    { cwd, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve, reject) => {
    let seen = '';
    child.stdout.on('data', (chunk) => {
      seen += String(chunk);
      if (seen.includes('ready')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`holder exited early (${String(code)})`)));
  });
  return child;
}

test('a checkout that a program holds open at the first try is gone after the second', async (t) => {
  const parent = parentOf(t);
  const folder = checkout(parent, 'merge-held01', MINUTE, JSON.stringify(ENDED));
  mkdirSync(join(folder, 'src'));
  writeFileSync(join(folder, 'src', 'a.txt'), 'a\n');
  // A program of this test stands inside, as a test does that outlived its gate.
  const inside = await holdFolderOpen(join(folder, 'src'));
  try {
    removeDeadCheckouts(parent, probe, NOW);
  } finally {
    inside.kill();
    await once(inside, 'exit');
  }
  // Where the system held the folder back, what is left is still known as a checkout.
  if (existsSync(folder)) assert.ok(existsSync(join(folder, '.git')));
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), []);
});

test('G6: an interrupted partial removal without a maker note preserves age so the next call finishes it', async (t) => {
  const parent = parentOf(t);
  const now = Date.now();
  const folder = join(parent, 'merge-held02');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '.git'), 'gitdir: /invented/repository/worktrees/merge-held02\n');
  const old = new Date(Math.floor((now - DEAD_AFTER_MS - MINUTE) / 1000) * 1000);
  let removedEntry: string;

  if (process.platform === 'win32') {
    mkdirSync(join(folder, 'src'), { recursive: true });
    removedEntry = join(folder, 'a.txt');
    writeFileSync(removedEntry, 'removed before held subfolder\n');
    writeFileSync(join(folder, 'src', 'b.txt'), 'held open\n');
    utimesSync(folder, old, old);
    const before = statSync(folder);

    const inside = await holdFolderOpen(join(folder, 'src'));
    try {
      removeDeadCheckouts(parent, null, now);
    } finally {
      inside.kill();
      await once(inside, 'exit');
    }
    const after = statSync(folder);
    assert.equal(existsSync(removedEntry), false, 'partial removal removed sibling entry');
    assert.equal(existsSync(join(folder, '.git')), true, 'pointer file stayed until last');
    assert.equal(after.mtimeMs, before.mtimeMs, 'folder mtime restored to original');
    assert.equal(after.atimeMs, before.atimeMs, 'folder atime restored to original');
  } else {
    if (process.getuid?.() === 0) {
      return t.skip('root can remove files inside read-only directories');
    }
    mkdirSync(join(folder, 'alpha'));
    writeFileSync(join(folder, 'alpha', 'a.txt'), 'a\n');
    mkdirSync(join(folder, 'beta'));
    writeFileSync(join(folder, 'beta', 'b.txt'), 'b\n');
    const [first, second] = readdirSync(folder).filter((name) => name !== '.git');
    assert.ok(first && second);
    removedEntry = join(folder, first);
    const blockedDir = join(folder, second);
    t.after(() => {
      try {
        chmodSync(blockedDir, 0o755);
      } catch {
        // Already removed.
      }
    });
    chmodSync(blockedDir, 0o555);
    utimesSync(folder, old, old);
    const before = statSync(folder);
    try {
      removeDeadCheckouts(parent, null, now);
    } finally {
      chmodSync(blockedDir, 0o755);
    }
    const after = statSync(folder);
    assert.equal(existsSync(removedEntry), false, 'partial removal removed sibling entry');
    assert.equal(existsSync(join(folder, '.git')), true, 'pointer file stayed until last');
    assert.equal(after.mtimeMs, before.mtimeMs, 'folder mtime restored to original');
    assert.equal(after.atimeMs, before.atimeMs, 'folder atime restored to original');
  }

  // Calling again immediately (same timestamp `now`, no maker note) must finish removal instead of
  // waiting another full day due to a renewed folder mtime.
  removeDeadCheckouts(parent, null, now);
  assert.deepEqual(readdirSync(parent), []);
});

test('a checkout whose root folder itself stays held open keeps its .git pointer and age for the next call', async (t) => {
  const parent = parentOf(t);
  const now = Date.now();
  const folder = join(parent, 'merge-held03');
  const pointerText = 'gitdir: /invented/repository/worktrees/merge-held03\n';
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '.git'), pointerText);
  const sibling = join(folder, 'a.txt');
  writeFileSync(sibling, 'removed before root rmdir fails\n');
  const old = new Date(Math.floor((now - DEAD_AFTER_MS - MINUTE) / 1000) * 1000);
  utimesSync(folder, old, old);
  const before = statSync(folder);

  if (process.platform === 'win32') {
    const inside = await holdFolderOpen(folder);
    try {
      removeDeadCheckouts(parent, null, now);
    } finally {
      inside.kill();
      await once(inside, 'exit');
    }
  } else {
    if (process.getuid?.() === 0) {
      return t.skip('root can remove directories inside read-only parents');
    }
    t.after(() => {
      try {
        chmodSync(parent, 0o755);
      } catch {
        // Already removed.
      }
    });
    chmodSync(parent, 0o555);
    try {
      removeDeadCheckouts(parent, null, now);
    } finally {
      chmodSync(parent, 0o755);
    }
  }

  const after = statSync(folder);
  assert.equal(existsSync(sibling), false, 'sibling file was removed');
  assert.equal(
    readFileSync(join(folder, '.git'), 'utf8'),
    pointerText,
    '.git pointer stayed intact so the next call still recognizes the checkout',
  );
  assert.equal(after.mtimeMs, before.mtimeMs, 'folder mtime restored to original');
  assert.equal(after.atimeMs, before.atimeMs, 'folder atime restored to original');

  removeDeadCheckouts(parent, null, now);
  assert.deepEqual(readdirSync(parent), []);
});

test('a new checkout is made after the dead ones are gone, under the name of its kind', (t) => {
  const parent = parentOf(t);
  const dead = checkout(parent, 'merge-dead01', 0);
  const old = new Date(Date.now() - DEAD_AFTER_MS - MINUTE);
  utimesSync(dead, old, old);
  const folder = newCheckout(parent, 'recheck');
  t.after(() => forgetMaker(folder));
  assert.match(folder.slice(parent.length + 1), /^recheck-[A-Za-z0-9]{6}$/u);
  assert.deepEqual(
    readdirSync(parent).filter((name) => !name.endsWith('.maker')),
    [folder.slice(parent.length + 1)],
  );
});

test('what is no checkout of Git stays, old as it is', (t) => {
  const parent = parentOf(t);
  const old = 3 * DEAD_AFTER_MS;
  // A folder without Git's pointer, one whose pointer is a folder, one with non-gitdir text, and a plain file.
  mkdirSync(join(parent, 'merge-plain1'));
  writeFileSync(join(parent, 'merge-plain1', 'notes.txt'), 'somebody wrote this\n');
  aged(join(parent, 'merge-plain1'), old);
  mkdirSync(join(parent, 'merge-clone1', '.git'), { recursive: true });
  aged(join(parent, 'merge-clone1'), old);
  mkdirSync(join(parent, 'merge-fake01'));
  writeFileSync(join(parent, 'merge-fake01', '.git'), 'not a worktree pointer\n');
  aged(join(parent, 'merge-fake01'), old);
  writeFileSync(join(parent, 'merge-file01'), 'a file\n');
  aged(join(parent, 'merge-file01'), old);
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), [
    'merge-clone1',
    'merge-fake01',
    'merge-file01',
    'merge-plain1',
  ]);
  assert.ok(existsSync(join(parent, 'merge-plain1', 'notes.txt')));
});

test('only the exact name of a checkout is looked at', (t) => {
  const parent = parentOf(t);
  const names = [
    'merge-aaaaa',
    'merge-aaaaaaa',
    'merge-short',
    'merge-toolong1',
    'merge-with_x',
    'other-aaaaaa',
    'probe-aaaaaa',
    'recheck-short',
    'recheckaaaaaa',
    'view-aaaaaa',
    'xmerge-aaaaaa',
  ];
  for (const name of names) checkout(parent, name, 3 * DEAD_AFTER_MS, JSON.stringify(ENDED));
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(
    readdirSync(parent).filter((name) => !name.endsWith('.maker')),
    names,
  );
});

test('the note names this process, is never written over, and goes with its checkout', (t) => {
  const parent = parentOf(t);
  const folder = join(parent, 'merge-eeeeee');
  mkdirSync(folder);
  noteMaker(folder, probe);
  noteMaker(folder, { ...probe, current: () => ENDED });
  // Written by the living maker and kept: the checkout stays, old or not.
  aged(folder, 3 * DEAD_AFTER_MS);
  writeFileSync(join(folder, '.git'), 'gitdir: /invented\n');
  aged(folder, 3 * DEAD_AFTER_MS);
  removeDeadCheckouts(parent, probe, NOW);
  assert.deepEqual(readdirSync(parent), ['merge-eeeeee', 'merge-eeeeee.maker']);
  forgetMaker(folder);
  assert.deepEqual(readdirSync(parent), ['merge-eeeeee']);
  // No probe, no note, and no failure either.
  noteMaker(folder, null);
  assert.deepEqual(readdirSync(parent), ['merge-eeeeee']);
  assert.doesNotThrow(() => removeDeadCheckouts(join(parent, 'absent'), probe, NOW));
});
