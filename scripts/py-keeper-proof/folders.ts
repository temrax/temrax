import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { systemTool } from '../windows-proof/process-table.ts';

export const ci = process.env.GITHUB_ACTIONS === 'true';

// The adapter accepts only folders that its user owns and that nobody else may write. The proof's
// scratch folder, which the run creates itself and deletes at its end, gets an access list of its
// own with only the user (`restrict`), as the product's `createOwnedFolder` and the test support do;
// its subfolders inherit it. A profile may pass full control to another account; this keeps such an
// entry out of the proof's folders without touching any existing folder. The hosted runner is an
// elevated administrator, whose new folders belong to the Administrators group: only there the
// proof also takes ownership of its folders, as scripts/windows-proof/adapter.ts does.
let sid: string | undefined;
export function owned(path: string, restrict = false): void {
  mkdirSync(path, { recursive: true });
  if (!ci && !restrict) return;
  sid ??= /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
  )?.[1];
  assert(sid);
  if (ci) execFileSync(systemTool('icacls.exe'), [path, '/setowner', '*' + sid]);
  if (restrict)
    execFileSync(systemTool('icacls.exe'), [
      path,
      '/inheritance:r',
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
    ]);
}

export function summary(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    medianMs: Math.round(sorted[Math.floor(sorted.length / 2)]!),
    minMs: Math.round(sorted[0]!),
    maxMs: Math.round(sorted.at(-1)!),
  };
}
