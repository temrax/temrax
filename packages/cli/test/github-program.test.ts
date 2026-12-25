import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { githubProgram, installedProgram } from '../src/deliver.ts';

// Re-root the absolute paths in a private fixture. Production still enumerates the candidates,
// checks the file, resolves links and decides which targets belong to the installation.
function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'temrax-gh-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const root = resolve('/');
  const file = (path: string) => join(base, relative(root, path));
  function place(path: string, mode = 0o755) {
    mkdirSync(dirname(file(path)), { recursive: true });
    writeFileSync(file(path), 'inert');
    chmodSync(file(path), mode);
  }
  function link(name: string, to: string) {
    mkdirSync(dirname(file(name)), { recursive: true });
    symlinkSync(file(to), file(name), 'junction');
  }
  function locate(names: readonly string[]) {
    const program = installedProgram(names.map(file));
    return program === undefined ? undefined : join(root, relative(base, program));
  }
  const find = (
    checkout = join(root, 'project'),
    home: () => string | undefined = () => join(root, 'account'),
  ) => githubProgram({ platform: process.platform }, locate, checkout, home);
  return { file, place, link, find };
}
const missing = { code: 'missing_gh' };
const linux = { skip: process.platform !== 'linux' };
const linuxbrew = join('/home', 'linuxbrew', '.linuxbrew');
for (const [entry, prefix] of [
  [join(linuxbrew, 'bin'), linuxbrew],
  ['/run/current-system/sw/bin', '/nix/store'],
  ['/nix/var/nix/profiles/default/bin', '/nix/store'],
] as const) {
  test('only a qualifying manager installation at ' + entry, linux, (t) => {
    const { file, place, link, find } = fixture(t);
    const bin = prefix + '/version/bin';
    const target = bin + '/gh';
    const other = prefix + '-other/bin';
    place(other + '/gh');
    link(entry, other);
    assert.throws(() => find(), missing);
    rmSync(file(entry));
    link(entry, bin);
    mkdirSync(file(target), { recursive: true });
    assert.throws(() => find(), missing);
    rmSync(file(target), { recursive: true });
    place(target, 0o644);
    assert.throws(() => find(), missing);
    chmodSync(file(target), 0o755);
    assert.throws(() => find(entry), missing);
    assert.throws(() => find(bin), missing);
    assert.equal(find(), target);
    place('/usr/bin/gh');
    assert.equal(find(), '/usr/bin/gh');
  });
}

test('a search path and user Nix profiles do not supply gh', linux, (t) => {
  const { place, link, find, file } = fixture(t);
  const bin = '/nix/store/version/bin';
  place(bin + '/gh');
  for (const name of [
    '/account/.nix-profile/bin',
    '/nix/var/nix/profiles/per-user/account/profile/bin',
  ])
    link(name, bin);
  const old = process.env.PATH;
  t.after(() => {
    if (old === undefined) delete process.env.PATH;
    else process.env.PATH = old;
  });
  process.env.PATH = file(bin);
  assert.throws(() => find(), missing);
});

test(
  'Scoop needs the account home and an executable under the gh installation',
  { skip: process.platform !== 'win32' },
  (t) => {
    const { file, place, link, find } = fixture(t);
    const folder = resolve('/account/scoop/apps/gh');
    const current = join(folder, 'current');
    const version = join(folder, '2.0');
    const target = join(version, 'bin', 'gh.exe');
    const other = folder + '-other';
    place(join(other, 'bin', 'gh.exe'));
    link(current, other);
    assert.throws(() => find(), missing);
    rmSync(file(current), { recursive: true });
    link(current, version);
    mkdirSync(file(target), { recursive: true });
    assert.throws(() => find(), missing);
    rmSync(file(target), { recursive: true });
    place(target);
    assert.equal(find(), target);
    assert.throws(() => find(join(current, 'bin')), missing);
    assert.throws(() => find(version), missing);
    const { USERPROFILE, SCOOP } = process.env;
    t.after(() => {
      if (USERPROFILE === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = USERPROFILE;
      if (SCOOP === undefined) delete process.env.SCOOP;
      else process.env.SCOOP = SCOOP;
    });
    process.env.USERPROFILE = resolve('/account');
    process.env.SCOOP = resolve('/account/scoop');
    assert.throws(() => find(undefined, () => undefined), missing);
    place('C:\\Program Files\\GitHub CLI\\gh.exe');
    assert.equal(find(), 'C:\\Program Files\\GitHub CLI\\gh.exe');
  },
);
