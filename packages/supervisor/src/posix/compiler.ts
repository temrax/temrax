import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { callCause, classifyHelper } from '../helper.ts';
import { keeperSource } from './keeper-source.ts';

export function prepare(slot: string): string {
  const target = join(slot, 'keeper-' + createHash('sha256').update(keeperSource).digest('hex'));
  if (existsSync(target)) return target;
  const temporary = mkdtempSync(join(slot, 'compile-'));
  try {
    const output = join(temporary, 'keeper');
    const since = Date.now();
    const result = spawnSync(
      'cc',
      ['-x', 'c', '-', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-o', output],
      {
        input: keeperSource,
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    // The compiler's own report travels with the failure: missing, refused, stopped or failing.
    if (result.error !== undefined || result.status !== 0)
      throw classifyHelper(callCause('compile', 'cc', result), since);
    renameSync(output, target);
    rmSync(temporary, { recursive: true, force: true });
    return target;
  } catch (error) {
    // A cleanup that fails too never replaces the build's own failure.
    try {
      rmSync(temporary, { recursive: true, force: true });
    } catch {
      // The temporary folder stays; the build's failure is the cause.
    }
    throw error;
  }
}
