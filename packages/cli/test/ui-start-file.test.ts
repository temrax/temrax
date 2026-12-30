import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { placesOf } from '../src/places.ts';
import { liveBrowser } from '../src/ui/browser.ts';
import { startLivePage } from '../src/ui/live-service.ts';
import { liveShell } from '../src/ui/page.ts';
import { makeWorld } from './support/world.ts';

test('the desktop receives only a private start file, removed on exchange or shutdown', async (t) => {
  const { host, home, root } = makeWorld(t);
  const repository = join(root, 'checkout');
  mkdirSync(repository);
  const snap = process.platform === 'linux';
  if (snap) {
    mkdirSync(join(home, 'snap', 'toy', 'common'), { recursive: true });
    for (const tool of ['xdg-open', 'xdg-mime'])
      writeFileSync(join(root, tool), '', { mode: 0o755 });
  }
  const starts: string[][] = [];
  const open = liveBrowser(
    process.platform,
    { ...host.environment, PATH: root, DISPLAY: ':0' },
    repository,
    () =>
      process.platform === 'win32'
        ? '"node.exe","4711","Console","1","9 K"'
        : snap
          ? 'toy_browser.desktop'
          : 'Aqua',
    (name, args) => {
      starts.push([name, ...args]);
      const child = new ChildProcess();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    },
    home,
  );
  assert.ok(open);
  const folder = join(placesOf(home).state, 'ui');
  const first = await startLivePage(liveShell());
  t.after(() => first.stop());
  assert.equal(await open(first.address, first.consumed), true);
  const check = (args: string[], address: string) => {
    assert.equal(args.length, 2);
    assert.ok(!args.join(' ').includes(new URL(address).hash.slice(6)));
    const name = basename(args[1]!);
    assert.match(name, /^temrax-start-.+\.html$/u);
    const local = join(folder, name);
    assert.equal(args[1], snap ? join(home, 'snap', 'toy', 'common', 'temrax', name) : local);
    for (const file of new Set([local, args[1]])) {
      if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077, 0);
      const html = readFileSync(file, 'utf8');
      assert.ok(html.includes('href="' + address + '"') && html.includes('location.replace('));
    }
    return [local, args[1]];
  };
  const active = check(starts[0]!, first.address);
  const expired = join(folder, 'temrax-start-1-12345678-1234-1234-1234-123456789abc.html');
  const saved = join(folder, 'temrax-start-saved.html');
  writeFileSync(saved, 'saved');
  writeFileSync(expired, 'expired');
  utimesSync(expired, 1, 1);
  const second = await startLivePage(liveShell());
  t.after(() => second.stop());
  assert.equal(await open(second.address, second.consumed), true);
  const pending = check(starts[1]!, second.address);
  assert.equal(existsSync(expired), false);
  assert.equal(readFileSync(saved, 'utf8'), 'saved');
  assert.ok(active.every((file) => existsSync(file)));
  const { origin, hash } = new URL(first.address);
  const result = await fetch(origin + '/open', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ code: hash.slice('#open='.length) }),
  });
  assert.equal(result.status, 200);
  await result.text();
  assert.ok(active.every((file) => !existsSync(file)));
  assert.ok(pending.every((file) => existsSync(file)));
  await second.stop();
  assert.ok(pending.every((file) => !existsSync(file)));
});
