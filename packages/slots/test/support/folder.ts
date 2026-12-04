import '../../../supervisor/test/support/helper-store.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const system = (tool: string) => join(process.env.SystemRoot!, 'System32', tool);

/**
 * A fresh folder below the temporary folder, in its long path form. On Windows only the user may
 * write to it, as the supervisor requires of the folders it builds its helper in (the supervisor's
 * own tests prepare their folders the same way).
 */
export function ownedFolder(prefix: string): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  if (process.platform === 'win32') {
    const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(
      execFileSync(system('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
      }),
    )![1]!;
    execFileSync(
      system('icacls.exe'),
      [folder, '/inheritance:r', '/grant:r', '*' + sid + ':(OI)(CI)F'],
      { stdio: 'ignore', windowsHide: true },
    );
  }
  return folder;
}
