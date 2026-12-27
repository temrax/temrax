// The watch over a review folder on a system that reports changes late, as macOS does. A stand-in
// plays the system, so every case runs everywhere.
import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildView, CheckoutRefusal, openCheckout } from '../src/index.ts';
import { temporaryFolder } from '../src/view/checkout.ts';
import { watchFolder, type WatchSystem } from '../src/view/folder-watch.ts';
import { memoryObjects } from './support/objects.ts';
import { checkoutRoot, security } from './support/view.ts';

type Listener = (event: string, name: string | null) => void;

/** Late events are played when the watch asks for its sign, right before the sign is reported. */
function system(played: {
  readonly platform?: NodeJS.Platform;
  readonly beforeSign?: (root: string, inside: Listener, ancestor: Listener) => void;
  readonly sign?: 'reported' | 'silent' | 'fails';
  /** So many first writes of the sign go unreported, as when a watch has just started. */
  readonly missed?: number;
  /** The sign is reported when this settles. */
  readonly hold?: Promise<void>;
  /** The sign is reported from this moment of the clock on. */
  readonly reportedFrom?: number;
  /** Follows the first report of the sign at once. */
  readonly afterSign?: (root: string, inside: Listener, ancestor: Listener) => void;
  readonly onSignWatch?: (parent: string) => void;
  readonly onFirstWatch?: (root: string) => void;
  /** This watcher fails while it is being closed. */
  readonly failsAtClose?: number;
  /** The checkout itself is reported right after its watch has started. */
  readonly reportAtStart?: boolean;
}) {
  const listeners: { folder: string; recursive: boolean; listener: Listener }[] = [];
  /** One place for each watcher; a watcher without a handler for its failure keeps it empty. */
  const errors: ((() => void) | undefined)[] = [];
  const open = new Set<number>();
  let signs = 0;
  let writes = 0;
  let size = 0;
  let forSignOnly: Listener | undefined;
  // A clock of its own: no test waits for the ten seconds. It stands while the sign is held back.
  let clock = 0;
  let held = played.hold !== undefined;
  void played.hold?.then(() => (held = false));
  const watch: WatchSystem['watch'] = (folder, { recursive }, listener) => {
    const own = errors.push(undefined) - 1;
    open.add(own);
    const root = listeners[0]?.folder;
    if (root === undefined) played.onFirstWatch?.(folder);
    let look: NodeJS.Timeout | undefined;
    // The watch for the sign is the second one over the parent of the checkout.
    const forSign =
      root !== undefined &&
      folder === dirname(root) &&
      listeners.some((entry) => entry.folder === folder);
    if (forSign) {
      signs += 1;
      forSignOnly = listener;
      played.onSignWatch?.(folder);
      const of = (wanted: string, deep: boolean) =>
        listeners.find((entry) => entry.folder === wanted && entry.recursive === deep)!.listener;
      // Signs already present when this watch starts belong to a neighbour checkout, not to this
      // checkout's own writes. Still forward neighbour events, but wait for our own sign before
      // counting writes or firing beforeSign/afterSign.
      const neighbours = new Set(
        existsSync(folder) ? readdirSync(folder).filter((entry) => entry.startsWith('sign-')) : [],
      );
      let first = true;
      // It stays with the watcher, and a sign may go away while it looks.
      look = setInterval(() => {
        if (held || clock < (played.reportedFrom ?? 0) || !existsSync(folder)) return;
        const signsThere = readdirSync(folder).filter((entry) => entry.startsWith('sign-'));
        if (signsThere.length === 0) return;
        const ownSigns = signsThere.filter((entry) => !neighbours.has(entry));
        if (ownSigns.length === 0) {
          if (played.sign !== 'silent' && played.sign !== 'fails')
            for (const name of signsThere) listener('rename', name);
          return;
        }
        const written = Math.max(
          ...ownSigns.map(
            (name) => statSync(join(folder, name), { throwIfNoEntry: false })?.size ?? 0,
          ),
        );
        if (written > size) writes += 1;
        size = Math.max(size, written);
        if (writes <= (played.missed ?? 0)) return;
        if (first)
          try {
            played.beforeSign?.(root, of(root, true), of(folder, false));
          } catch (error) {
            // Windows moves no folder while the sign in it is still being closed.
            if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
            throw error;
          }
        const following = first;
        first = false;
        if (played.sign === 'fails') errors.at(-1)!();
        // Like the system, it reports every sign in the folder, a neighbour's as well.
        else if (played.sign !== 'silent') for (const name of signsThere) listener('rename', name);
        if (following) played.afterSign?.(root, of(root, true), of(folder, false));
      }, 1);
      look.unref();
    } else {
      listeners.push({ folder, recursive, listener });
      if (played.reportAtStart && listeners.length === 2) listener('rename', basename(root!));
    }
    return {
      close: () => {
        if (played.failsAtClose === own) errors[own]!();
        open.delete(own);
        clearInterval(look);
      },
      on(event: string, heard: () => void) {
        if (event === 'error') errors[own] = heard;
        return this;
      },
    } as ReturnType<WatchSystem['watch']>;
  };
  return {
    watch: {
      platform: played.platform ?? 'darwin',
      watch,
      now: () => clock,
      pause: async (ms) => {
        if (!held) clock += ms;
        // A test of the limit goes straight to its last moments.
        const waitsLong = played.sign === 'silent' || played.reportedFrom !== undefined;
        if (waitsLong) clock = Math.max(clock, 9_790);
        // Reports come while the pause runs.
        await delay(5);
      },
    } satisfies WatchSystem,
    clock: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    inside: (name: string, event = 'rename') => listeners[0]!.listener(event, name),
    beside: (root: string, event: string, name: string | null) =>
      listeners.find(({ folder }) => folder === dirname(root))!.listener(event, name),
    ancestor: (root: string) =>
      listeners.find(({ folder }) => folder === dirname(root))!.listener('rename', basename(root)),
    /** All watchers, the one for the sign last. */
    watchers: () => errors.length,
    fail: (watcher = 0) => errors[watcher]!(),
    whileWaiting: (name: string) => forSignOnly?.('rename', name),
    waits: () => forSignOnly !== undefined,
    open: () => open.size,
    signs: () => signs,
    writes: () => writes,
  };
}

/** A folder for one test. What a test leaves in it is read-only and is made writable first. */
function ownFolder(t: TestContext): string {
  const folder = mkdtempSync(join(checkoutRoot(), 'outer-'));
  t.after(async () => {
    for (const name of readdirSync(folder, { recursive: true, encoding: 'utf8' }))
      chmodSync(join(folder, name), 0o755);
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return folder;
}

/** An attempt has two folders: the view and one for the temporary files of the client. */
const foldersOf = (checkout: string) => [basename(checkout), basename(temporaryFolder(checkout))];

/** After the end nothing may be written any more, also when time goes on. */
async function expectOnly(
  names: readonly string[],
  parent: string,
  played: ReturnType<typeof system>,
): Promise<void> {
  const time = () => statSync(parent, { bigint: true }).mtimeNs;
  assert.deepEqual(readdirSync(parent).sort(), names);
  const before = time();
  // First one more turn of the writing, then far beyond the limit.
  for (const ms of [20, 60_000]) {
    played.advance(ms);
    await delay(30);
    assert.deepEqual(readdirSync(parent).sort(), names);
    assert.equal(time(), before, 'nothing came and went either');
  }
}

async function smallView() {
  const objects = memoryObjects();
  const base = objects.commit({ 'a.txt': 'one\n' });
  const candidate = objects.commit({ 'a.txt': 'two\n' });
  return buildView({ objects, base, candidate, security });
}

test('what a client does with its folder for temporary files does not touch the view', async (t) => {
  for (const played of [undefined, system({})]) {
    const checkout = await openCheckout(await smallView(), ownFolder(t), played?.watch);
    try {
      const temporary = temporaryFolder(checkout.path);
      writeFileSync(join(temporary, 'a'), 'one');
      writeFileSync(join(temporary, 'a'), 'another');
      renameSync(join(temporary, 'a'), join(temporary, 'b'));
      await rm(temporary, { recursive: true });
      mkdirSync(temporary);
      played?.beside(checkout.path, 'rename', basename(temporary));
      // Time for the real system to report it.
      if (!played) await delay(500);
      assert.equal(await checkout.intact(), true);
      // A change in the view beside it still counts. The view is there to be read only.
      const folder = join(checkout.path, 'candidate');
      chmodSync(folder, 0o755);
      writeFileSync(join(folder, 'added.txt'), 'from the client');
      chmodSync(folder, 0o555);
      assert.equal(await checkout.intact(), false);
    } finally {
      // An open watch would keep the process of a failed test alive.
      await checkout.remove();
    }
  }
});

test('late reports of our own writing do not count, and the sign leaves nothing behind', async (t) => {
  const parent = ownFolder(t);
  let sign = '';
  const late = system({
    beforeSign(root, inside, ancestor) {
      sign = readdirSync(parent).find((name) => name.startsWith('sign-'))!;
      inside('rename', 'candidate/a.txt');
      ancestor('rename', basename(root));
    },
  });
  const checkout = await openCheckout(await smallView(), parent, late.watch);
  assert.equal(await checkout.intact(), true);
  assert.equal(late.open(), late.watchers(), 'closing one watcher would start the others anew');
  await expectOnly(foldersOf(checkout.path), parent, late);
  // The system reports late that the sign is gone.
  late.beside(checkout.path, 'rename', sign);
  assert.equal(await checkout.intact(), true);
  await checkout.remove();
});

for (const [what, change] of [
  [
    'a change',
    (root: string) => {
      const file = join(root, 'candidate', 'a.txt');
      chmodSync(file, 0o644);
      writeFileSync(file, 'other\n');
      chmodSync(file, 0o444);
    },
  ],
  [
    'a change of mode and its reversal',
    (root: string) => {
      const file = join(root, 'candidate', 'a.txt');
      chmodSync(file, 0o644);
      chmodSync(file, 0o444);
    },
  ],
  [
    'a folder moved away and back',
    (root: string) => {
      chmodSync(root, 0o755);
      renameSync(join(root, 'base'), join(root, 'gone'));
      renameSync(join(root, 'gone'), join(root, 'base'));
      chmodSync(root, 0o555);
    },
  ],
] as const)
  test(`${what} while the watch waits for its sign refuses the checkout and leaves nothing`, async (t) => {
    const parent = ownFolder(t);
    // Some file systems count time in steps. The second sign comes a step later.
    let changed = false;
    const beforeSign = (root: string) => {
      change(root);
      changed = true;
    };
    const during = system({ missed: 1, beforeSign });
    await assert.rejects(openCheckout(await smallView(), parent, during.watch), CheckoutRefusal);
    assert.ok(changed);
    assert.equal(during.open(), 0, 'every watcher is closed');
    assert.ok(during.clock() < 1_000, `for the change and not for the limit: ${during.clock()}`);
    await expectOnly([], parent, during);
  });

test('a parent folder replaced while the watch waits refuses the checkout', async (t) => {
  const outer = ownFolder(t);
  const parent = join(outer, 'parent');
  const gone = join(outer, 'gone');
  mkdirSync(parent);
  let replaced = false;
  const during = system({
    beforeSign() {
      renameSync(parent, gone);
      cpSync(gone, parent, { recursive: true, preserveTimestamps: true });
      replaced = true;
    },
  });
  await assert.rejects(openCheckout(await smallView(), parent, during.watch), CheckoutRefusal);
  assert.ok(replaced);
  assert.equal(during.open(), 0);
  assert.ok(during.clock() < 1_000, `for the change and not for the limit: ${during.clock()}`);
  // What somebody carried off is theirs. Where the checkout was written nothing stays.
  await expectOnly([], parent, during);
});

test('after the sign a move in the checkout, of the checkout or a failed watch counts', async (t) => {
  for (const change of ['inside', 'ancestor', 'fail'] as const) {
    const quiet = system({});
    const checkout = await openCheckout(await smallView(), ownFolder(t), quiet.watch);
    assert.equal(await checkout.intact(), true);
    // What the client does in its own folder beside it hides none of them.
    quiet.beside(checkout.path, 'rename', basename(temporaryFolder(checkout.path)));
    if (change === 'inside') quiet.inside('candidate/a.txt');
    else if (change === 'ancestor') quiet.ancestor(checkout.path);
    else quiet.fail();
    quiet.beside(checkout.path, 'rename', basename(temporaryFolder(checkout.path)));
    assert.equal(await checkout.intact(), false, change);
    await checkout.remove();
  }
});

test('without a report of the sign the checkout is refused and nothing stays open', async (t) => {
  for (const sign of ['silent', 'fails'] as const) {
    const parent = ownFolder(t);
    const mute = system({ sign });
    await assert.rejects(openCheckout(await smallView(), parent, mute.watch), CheckoutRefusal);
    assert.equal(mute.open(), 0);
    if (sign === 'silent') assert.ok(mute.clock() >= 10_000, `refused at ${mute.clock()}`);
    // A watcher that failed is answered at once and not at the limit.
    if (sign === 'fails') assert.ok(mute.clock() < 1_000, `refused at ${mute.clock()}`);
    await expectOnly([], parent, mute);
  }
});

test('a sign that the system missed is written again', async (t) => {
  const parent = ownFolder(t);
  const missing = system({
    missed: 3,
    beforeSign: (_root, inside) => inside('rename', 'candidate/a.txt'),
  });
  const checkout = await openCheckout(await smallView(), parent, missing.watch);
  assert.ok(missing.writes() >= 4, `${missing.writes()} writes`);
  assert.equal(await checkout.intact(), true);
  await expectOnly(foldersOf(checkout.path), parent, missing);
  await checkout.remove();
});

test('of two checkouts opened below one parent the sign of the first opens only the first', async (t) => {
  const parent = ownFolder(t);
  const view = await smallView();
  const signs = () => readdirSync(parent).filter((name) => name.startsWith('sign-'));
  let report: () => void = () => undefined;
  const waiting = system({ hold: new Promise((resolve) => (report = resolve)) });
  let opened = false;
  const second = openCheckout(view, parent, waiting.watch).finally(() => (opened = true));
  while (signs().length === 0) await delay(1);
  const [signOfSecond] = signs();
  let signOfFirst: string | undefined;
  const alone = system({
    // The system reports the sign of the first one to both watches.
    beforeSign: () => {
      signOfFirst = signs().find((name) => name !== signOfSecond);
      if (signOfFirst) waiting.whileWaiting(signOfFirst);
    },
  });
  const first = await openCheckout(view, parent, alone.watch);
  await delay(20);
  assert.ok(signOfFirst, 'each checkout has a sign of its own');
  assert.equal(opened, false, 'only its own sign opens a checkout');
  report();
  const checkout = await second;
  // What happens to the neighbour and its sign is none of this checkout.
  waiting.beside(checkout.path, 'rename', basename(first.path));
  waiting.beside(checkout.path, 'rename', signOfFirst);
  waiting.beside(checkout.path, 'change', basename(checkout.path));
  waiting.inside('candidate/a.txt', 'change');
  assert.equal(await checkout.intact(), true);
  assert.equal(await first.intact(), true);
  waiting.beside(checkout.path, 'rename', null);
  assert.equal(await checkout.intact(), false, 'an event without a name counts');
  await first.remove();
  await checkout.remove();
});

test('a sign that cannot be written refuses the checkout at once', async (t) => {
  const outer = ownFolder(t);
  const parent = join(outer, 'parent');
  mkdirSync(parent);
  const blocked = system({ onSignWatch: () => renameSync(parent, join(outer, 'gone')) });
  await assert.rejects(openCheckout(await smallView(), parent, blocked.watch), CheckoutRefusal);
  assert.equal(blocked.open(), 0);
  assert.equal(blocked.clock(), 0);
});

for (const what of ['inside', 'ancestor'] as const)
  test(`one report (${what}) that follows the sign at once counts`, async (t) => {
    const following = system({
      afterSign: (root, inside, ancestor) =>
        what === 'inside'
          ? inside('rename', 'candidate/a.txt')
          : ancestor('rename', basename(root)),
    });
    const checkout = await openCheckout(await smallView(), ownFolder(t), following.watch);
    assert.equal(await checkout.intact(), false);
    await checkout.remove();
  });

test('the sign may take almost ten seconds, and not longer', async (t) => {
  const slow = system({ reportedFrom: 9_900 });
  const checkout = await openCheckout(await smallView(), ownFolder(t), slow.watch);
  assert.equal(await checkout.intact(), true);
  assert.ok(slow.clock() >= 9_900, `opened at ${slow.clock()}`);
  await checkout.remove();

  // This report comes during the last pause, when the ten seconds are over.
  const late = system({ reportedFrom: 10_001 });
  await assert.rejects(openCheckout(await smallView(), ownFolder(t), late.watch), CheckoutRefusal);
  assert.ok(late.clock() > 10_000 && late.clock() < 10_100, `refused at ${late.clock()}`);
});

// Whatever watcher fails and whenever it does, nothing it guarded is accepted any more.
for (const platform of ['linux', 'win32', 'darwin'] as const)
  for (const moment of ['before the sign', 'with the sign', 'in use', 'at the close'] as const) {
    if (moment.endsWith('the sign') && platform !== 'darwin') continue;
    test(`the failure of any watcher ${moment} is kept (${platform})`, async (t) => {
      const root = join(ownFolder(t), 'checkout');
      mkdirSync(root);
      let watchers = 1;
      for (let at = 0; at < watchers; at += 1) {
        const failing: ReturnType<typeof system> = system({
          platform,
          ...(moment === 'before the sign' ? { beforeSign: () => failing.fail(at) } : {}),
          ...(moment === 'with the sign' ? { afterSign: () => failing.fail(at) } : {}),
          ...(moment === 'at the close' ? { failsAtClose: at } : {}),
        });
        const watched = await watchFolder(root, failing.watch);
        const early = moment.endsWith('the sign');
        assert.equal(watched.touched(), early, `watcher ${at} right after the start`);
        assert.equal(watched.start === 'no_sign', early);
        if (moment === 'in use') failing.fail(at);
        if (moment === 'in use') assert.equal(watched.touched(), true, `watcher ${at}`);
        watched.close();
        assert.equal(watched.touched(), true, `watcher ${at} after the close`);
        assert.equal(failing.open(), 0);
        watchers = failing.watchers();
      }
      // The folder, its parent and the folders above, and on macOS the one for the sign.
      assert.ok(watchers > (platform === 'darwin' ? 3 : 2), `${watchers} watchers`);
    });
  }

test('a watcher that fails while the checkout waits is not forgotten when the sign arrives', async (t) => {
  const parent = ownFolder(t);
  let watchers = 1;
  for (let at = 0; at < watchers; at += 1) {
    let failed = false;
    const failing: ReturnType<typeof system> = system({
      beforeSign: () => {
        failing.fail(at);
        failed = true;
      },
    });
    await assert.rejects(
      openCheckout(await smallView(), parent, failing.watch),
      CheckoutRefusal,
      `watcher ${at}`,
    );
    assert.ok(failed);
    assert.equal(failing.open(), 0);
    await expectOnly([], parent, failing);
    watchers = failing.watchers();
  }
  assert.ok(watchers > 3, `${watchers} watchers`);
});

for (const platform of ['linux', 'win32', 'darwin'] as const)
  test(`a checkout whose watcher fails in use is not intact, whichever watcher it is (${platform})`, async (t) => {
    let watchers = 1;
    for (let at = 0; at < watchers; at += 1) {
      const failing = system({ platform });
      const checkout = await openCheckout(await smallView(), ownFolder(t), failing.watch);
      assert.equal(failing.open(), failing.watchers(), 'every watcher is still open');
      assert.equal(await checkout.intact(), true);
      failing.fail(at);
      assert.equal(await checkout.intact(), false, `watcher ${at}`);
      await checkout.remove();
      watchers = failing.watchers();
    }
    assert.ok(watchers > (platform === 'darwin' ? 3 : 2), `${watchers} watchers`);
  });

for (const silent of [null, 'darwin', 'linux'] as const)
  test(`a checkout replaced by an equal one in use is noticed${silent ? ` without a report (${silent})` : ''}`, async (t) => {
    const outer = ownFolder(t);
    const checkout = await openCheckout(
      await smallView(),
      outer,
      silent ? system({ platform: silent }).watch : undefined,
    );
    const gone = join(outer, 'gone');
    assert.equal(await checkout.intact(), true);
    try {
      renameSync(checkout.path, gone);
    } catch (error) {
      // Windows moves no folder that is watched: then nothing can take its place.
      assert.ok(process.platform === 'win32' && !silent, String(error));
      checkout.retain();
      return;
    }
    cpSync(gone, checkout.path, { recursive: true, preserveTimestamps: true });
    const intact = await checkout.intact();
    checkout.retain();
    assert.equal(intact, false);
  });

for (const [when, platform] of [
  ['during the wait', 'darwin'],
  ['in use', 'darwin'],
  ['in use', 'linux'],
] as const)
  test(`a folder of the path replaced ${when} is noticed without a report (${platform})`, async (t) => {
    const outer = ownFolder(t);
    const middle = join(outer, 'middle');
    const gone = join(outer, 'gone');
    const parent = join(middle, 'parent');
    mkdirSync(parent, { recursive: true });
    // The checkout and its parent stay the same folders. Only the one above them is another one.
    let replaced = false;
    const replace = () => {
      if (!existsSync(gone)) renameSync(middle, gone);
      mkdirSync(middle, { recursive: true });
      renameSync(join(gone, 'parent'), parent);
      replaced = true;
    };
    const during = when === 'during the wait';
    const quiet = system({ platform, ...(during ? { beforeSign: replace } : {}) });
    const opening = openCheckout(await smallView(), parent, quiet.watch);
    if (during) {
      await assert.rejects(opening, CheckoutRefusal);
      assert.ok(replaced);
      assert.ok(quiet.clock() < 1_000, `for the change and not for the limit: ${quiet.clock()}`);
      return;
    }
    const checkout = await opening;
    assert.equal(await checkout.intact(), true);
    replace();
    const intact = await checkout.intact();
    checkout.retain();
    assert.equal(intact, false);
  });

test('Linux and Windows count a report from the first moment on', async (t) => {
  for (const platform of ['linux', 'win32'] as const) {
    const early = system({ platform, reportAtStart: true });
    const checkout = await openCheckout(await smallView(), ownFolder(t), early.watch);
    assert.equal(await checkout.intact(), false);
    await checkout.remove();
  }
});

test('Linux and Windows ask for no sign, and every event since the start counts', async (t) => {
  for (const platform of ['linux', 'win32'] as const) {
    const parent = ownFolder(t);
    // A file that comes and goes beside the checkout moves the time of the folder that holds it.
    const time = () => statSync(parent, { bigint: true }).mtimeNs;
    let before = 0n;
    const onFirstWatch = () => {
      before = time();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
    };
    const direct = system({ platform, onFirstWatch });
    const checkout = await openCheckout(await smallView(), parent, direct.watch);
    assert.equal(time(), before, 'nothing was written beside the checkout');
    assert.equal(direct.signs(), 0);
    assert.equal(direct.clock(), 0, 'it did not wait');
    assert.equal(direct.open(), direct.watchers(), 'every watcher is still open');
    assert.equal(await checkout.intact(), true);
    await expectOnly(foldersOf(checkout.path), parent, direct);
    direct.inside('candidate/a.txt');
    assert.equal(await checkout.intact(), false);
    await checkout.remove();
  }
});

test('untouched one-file checkouts stay intact on this system, and a moved folder is noticed', async (t) => {
  const view = await smallView();
  const answers = await Promise.all(
    Array.from({ length: 10 }, async (_, index) => {
      const checkout = await openCheckout(view, checkoutRoot());
      t.after(() => checkout.remove());
      await delay(200);
      const untouched = await checkout.intact();
      if (index % 2 === 0) {
        chmodSync(checkout.path, 0o755);
        renameSync(join(checkout.path, 'base'), join(checkout.path, 'gone'));
        renameSync(join(checkout.path, 'gone'), join(checkout.path, 'base'));
        chmodSync(checkout.path, 0o555);
        assert.equal(await checkout.intact(), false);
      }
      return untouched;
    }),
  );
  assert.deepEqual(answers, Array(10).fill(true));
});
