// The watch over a review folder on a system that reports changes late, as macOS does. A stand-in
// plays the system, so every case runs everywhere.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { buildView, CheckoutRefusal, openCheckout } from '../src/index.ts';
import type { WatchSystem } from '../src/view/folder-watch.ts';
import { memoryObjects } from './support/objects.ts';
import { checkoutRoot, security } from './support/view.ts';

type Listener = (event: string, name: string | null) => void;

/** Late events are played when the watch asks for its sign, right before the sign is reported. */
function system(played: {
  readonly platform?: NodeJS.Platform;
  readonly beforeSign?: (root: string, inside: Listener, ancestor: Listener) => void;
  readonly sign?: 'reported' | 'silent' | 'fails';
}) {
  const listeners: { folder: string; recursive: boolean; listener: Listener }[] = [];
  const errors: (() => void)[] = [];
  let open = 0;
  let signs = 0;
  const watch: WatchSystem['watch'] = (folder, { recursive }, listener) => {
    open += 1;
    const root = listeners[0]?.folder;
    // The watch for the sign is the second one over the parent of the checkout.
    const forSign =
      root !== undefined &&
      folder === dirname(root) &&
      listeners.some((entry) => entry.folder === folder);
    if (forSign) {
      signs += 1;
      const look = setInterval(() => {
        const name = readdirSync(folder).find((entry) => entry.startsWith('sign-'));
        if (name === undefined) return;
        clearInterval(look);
        const of = (wanted: string, deep: boolean) =>
          listeners.find((entry) => entry.folder === wanted && entry.recursive === deep)!.listener;
        played.beforeSign?.(root, of(root, true), of(folder, false));
        if (played.sign === 'fails') errors.at(-1)!();
        else if (played.sign !== 'silent') listener('rename', name);
      }, 1);
      if (played.sign === 'silent') setTimeout(() => clearInterval(look), 40);
    } else listeners.push({ folder, recursive, listener });
    return {
      close: () => {
        open -= 1;
      },
      on(event: string, heard: () => void) {
        if (event === 'error') errors.push(heard);
        return this;
      },
    } as ReturnType<WatchSystem['watch']>;
  };
  return {
    watch: { platform: played.platform ?? 'darwin', watch, signLimitMs: 50 } satisfies WatchSystem,
    inside: (name: string) => listeners[0]!.listener('rename', name),
    ancestor: (root: string) =>
      listeners.find(({ folder }) => folder === dirname(root))!.listener('rename', basename(root)),
    fail: () => errors[0]!(),
    open: () => open,
    signs: () => signs,
  };
}

async function smallView() {
  const objects = memoryObjects();
  const base = objects.commit({ 'a.txt': 'one\n' });
  const candidate = objects.commit({ 'a.txt': 'two\n' });
  return buildView({ objects, base, candidate, security });
}

test('late reports of our own writing do not count, and the sign leaves nothing behind', async (t) => {
  const parent = checkoutRoot();
  const late = system({
    beforeSign(root, inside, ancestor) {
      inside('rename', 'candidate/a.txt');
      ancestor('rename', basename(root));
    },
  });
  const checkout = await openCheckout(await smallView(), parent, late.watch);
  t.after(() => checkout.remove());
  assert.equal(await checkout.intact(), true);
  assert.equal(
    readdirSync(parent).some((name) => name.startsWith('sign-')),
    false,
  );
});

test('a change while the watch waits for its sign refuses the checkout and removes it', async () => {
  const parent = checkoutRoot();
  let opened = '';
  const during = system({
    beforeSign(root) {
      opened = root;
      const file = join(root, 'candidate', 'a.txt');
      chmodSync(file, 0o644);
      writeFileSync(file, 'other\n');
      chmodSync(file, 0o444);
    },
  });
  await assert.rejects(
    openCheckout(await smallView(), parent, during.watch),
    (error) => error instanceof CheckoutRefusal && /changed before its use/u.test(error.message),
  );
  assert.equal(existsSync(opened), false);
  assert.equal(during.open(), 0, 'every watcher is closed');
});

test('a folder moved away and back while the watch waits refuses the checkout', async () => {
  const during = system({
    beforeSign(root) {
      chmodSync(root, 0o755);
      renameSync(join(root, 'base'), join(root, 'gone'));
      renameSync(join(root, 'gone'), join(root, 'base'));
      chmodSync(root, 0o555);
    },
  });
  await assert.rejects(
    openCheckout(await smallView(), checkoutRoot(), during.watch),
    /changed before its use/u,
  );
});

test('after the sign a move in the checkout, of the checkout or a failed watch counts', async (t) => {
  for (const change of ['inside', 'ancestor', 'fail'] as const) {
    const quiet = system({});
    const checkout = await openCheckout(await smallView(), checkoutRoot(), quiet.watch);
    t.after(() => checkout.remove());
    assert.equal(await checkout.intact(), true);
    if (change === 'inside') quiet.inside('candidate/a.txt');
    else if (change === 'ancestor') quiet.ancestor(checkout.path);
    else quiet.fail();
    assert.equal(await checkout.intact(), false, change);
  }
});

test('a watch that failed before the sign is not forgotten', async (t) => {
  const failing: ReturnType<typeof system> = system({ beforeSign: () => failing.fail() });
  const checkout = await openCheckout(await smallView(), checkoutRoot(), failing.watch);
  t.after(() => checkout.remove());
  assert.equal(await checkout.intact(), false);
});

test('without a report of the sign the checkout is refused and nothing stays open', async () => {
  for (const sign of ['silent', 'fails'] as const) {
    const parent = checkoutRoot();
    const before = readdirSync(parent);
    const mute = system({ sign });
    await assert.rejects(
      openCheckout(await smallView(), parent, mute.watch),
      /did not report a change made for this check/u,
    );
    assert.deepEqual(readdirSync(parent), before);
    assert.equal(mute.open(), 0);
  }
});

test('Linux and Windows ask for no sign, and every event since the start counts', async (t) => {
  for (const platform of ['linux', 'win32'] as const) {
    const direct = system({ platform });
    const checkout = await openCheckout(await smallView(), checkoutRoot(), direct.watch);
    t.after(() => checkout.remove());
    assert.equal(direct.signs(), 0);
    direct.inside('candidate/a.txt');
    assert.equal(await checkout.intact(), false);
  }
});

test('untouched one-file checkouts stay intact on this system, and a moved folder is noticed', async (t) => {
  const view = await smallView();
  const answers = await Promise.all(
    Array.from({ length: 10 }, async (_, index) => {
      const checkout = await openCheckout(view, checkoutRoot());
      t.after(() => checkout.remove());
      await new Promise((resolve) => setTimeout(resolve, 200));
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
