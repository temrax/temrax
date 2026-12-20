// Counterchecks use OS observations only. No product folder checks or account lists.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

const windows = process.platform === 'win32';
const system = (name: string) => join(process.env.SystemRoot!, 'System32', name);

export function inspect(path: string): { owned: boolean; shared: boolean; permissions: string } {
  const entry = lstatSync(path);
  assert.ok(entry.isDirectory());
  if (!windows)
    return {
      owned: entry.uid === process.getuid!(),
      shared: Boolean(entry.mode & 0o022),
      permissions: entry.uid + '/' + entry.mode,
    };
  // Read the security descriptor via .NET, independently of the supervisor's script.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [System.Security.Principal.SecurityIdentifier]',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl = (Get-Item -LiteralPath $env:TEST_FOLDER).GetAccessControl()',
    "$trusted = @($me.Value,'S-1-5-18','S-1-5-32-544')",
    '$rights = [System.Security.AccessControl.FileSystemRights]',
    '$write = $rights::Write -bor $rights::Delete -bor $rights::ChangePermissions -bor $rights::TakeOwnership -bor $rights::DeleteSubdirectoriesAndFiles',
    '$rules = $acl.GetAccessRules($true,$true,$sid) | Where-Object {',
    "  $_.IdentityReference.Value -notin $trusted -and $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights -band $write)",
    '}',
    '[pscustomobject]@{owned=$acl.GetOwner($sid).Equals($me);shared=[bool]$rules;permissions=$acl.Sddl} | ConvertTo-Json -Compress',
  ].join('\n');
  return JSON.parse(
    execFileSync(
      system('WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, TEST_FOLDER: path } },
    ),
  );
}

export function share(path: string) {
  if (windows) {
    const acl = (...args: string[]) =>
      execFileSync(system('icacls.exe'), [path, ...args], {
        windowsHide: true,
        stdio: 'ignore',
      });
    acl('/inheritance:d');
    acl('/grant', '*S-1-1-0:(OI)(CI)M');
    acl('/inheritance:r');
  } else chmodSync(path, 0o777);
  const before = inspect(path);
  assert.ok(before.owned && before.shared);
  return () =>
    assert.ok(
      inspect(path).permissions === before.permissions,
      'the ACL and owner must stay unchanged',
    );
}

const variables = ['TMP', 'TEMP', 'TMPDIR'];

export function useTemp(t: TestContext, path: string) {
  for (const key of variables) set(t, key, path);
  return () => {
    for (const key of variables) assert.equal(process.env[key], path);
  };
}

function set(t: TestContext, key: string, value: string) {
  const before = process.env[key];
  process.env[key] = value;
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
}

// A short home also exercises sockets on hosts with long platform temp paths.
export function syntheticHome(t: TestContext, bytes?: number) {
  const parent = realpathSync.native(mkdtempSync(join(windows ? tmpdir() : '/tmp', 'tw-')));
  t.after(() => rmSync(parent, { force: true, recursive: true, maxRetries: 3 }));
  const home = join(
    parent,
    bytes === undefined ? 'home' : 'x'.repeat(bytes - Buffer.byteLength(parent) - 1),
  );
  mkdirSync(home, { mode: 0o700 });
  set(t, windows ? 'USERPROFILE' : 'HOME', home);
  assert.equal(homedir(), home);
  return { root: join(home, '.temrax', 'state', 'tmp'), temp: join(parent, 'absent') };
}

export async function workPair(
  t: TestContext,
  valid: (root: string) => Promise<void>,
  refused: () => Promise<void>,
) {
  const { root, temp } = syntheticHome(t);
  const unchanged = useTemp(t, temp);
  await valid(root);
  unchanged();
  assert.equal(existsSync(temp), false);
  assertEmptyWorkRoot(root);
  mkdirSync(temp, { mode: 0o700 });
  const intact = share(root);
  await refused();
  intact();
  unchanged();
  assertEmptyWorkRoot(root);
  assert.deepEqual(readdirSync(temp), []);
}

export function assertEmptyWorkRoot(root: string) {
  assert.deepEqual(readdirSync(root), []);
}
