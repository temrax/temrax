import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { systemTool } from '../windows-proof/process-table.ts';

export const ci = process.env.GITHUB_ACTIONS === 'true';

// The hosted runner is an elevated administrator: what it creates belongs to the Administrators
// group, and the adapter accepts only folders its user owns. Only there the proof takes ownership
// of its own scratch folders, as scripts/windows-proof/adapter.ts does; a host is left as it is.
let sid: string | undefined;
export function owned(path: string, restrict = false): void {
  mkdirSync(path, { recursive: true });
  if (!ci) return;
  sid ??= /"(S-1-[0-9-]+)"\s*$/i.exec(
    execFileSync(systemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }),
  )?.[1];
  assert(sid);
  execFileSync(systemTool('icacls.exe'), [path, '/setowner', '*' + sid]);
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
