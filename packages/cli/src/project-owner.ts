import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// A restricted process can retain a high integrity label without the administrator
// role. Read the effective role and owner together, for advice only.
const query = `
$ErrorActionPreference = 'Stop'
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  [IO.Directory]::GetAccessControl($env:TEMRAX_PROJECT_PATH).GetOwner([Security.Principal.SecurityIdentifier]).Value
}`;

export function projectOwnerAdvice(platform: NodeJS.Platform, root: string): string | null {
  const windows = process.env.SystemRoot;
  if (
    platform !== 'win32' ||
    process.platform !== 'win32' ||
    !windows ||
    !isAbsolute(windows) ||
    !existsSync(join(root, '.git'))
  )
    return null;
  const answer = spawnSync(
    join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', query],
    {
      env: { ...process.env, TEMRAX_PROJECT_PATH: root },
      windowsHide: true,
      timeout: 15000,
      encoding: 'utf8',
    },
  );
  if (answer.status !== 0 || answer.stdout.trim() !== 'S-1-5-32-544') return null;
  return 'This project belongs to the group Administrators. Clone it again in a normal terminal and keep this folder until your work is moved.';
}
