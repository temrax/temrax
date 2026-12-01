import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { keeperSource } from './keeper-source.ts';

export function prepare(slot: string): string {
  const target = join(slot, 'keeper-' + createHash('sha256').update(keeperSource).digest('hex'));
  if (existsSync(target)) return target;
  const temporary = mkdtempSync(join(slot, 'compile-'));
  try {
    const output = join(temporary, 'keeper');
    const result = spawnSync(
      'cc',
      ['-x', 'c', '-', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', output],
      {
        input: keeperSource,
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    if (result.status !== 0) throw new Error('compiler-unavailable', { cause: result.stderr });
    renameSync(output, target);
    return target;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
