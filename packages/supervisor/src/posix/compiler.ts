import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { provisionHelper } from '../artifact.ts';
import type { HelperArtifact, HelperBuilder } from '../artifact.ts';
import { callCause, classifyHelper } from '../helper.ts';
import { keeperSource } from './keeper-source.ts';

const flags = ['-x', 'c', '-', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror'];

// The compiler's own account of itself (`cc -v`: version, target and configuration), asked once
// per process. A compiler that cannot answer leaves the version unknown and nothing is built.
let compiler: string | undefined;
function compilerIdentity(): string {
  if (compiler !== undefined) return compiler;
  const since = Date.now();
  // In the C locale, so the statement does not change with the user's language.
  const result = spawnSync('cc', ['-v'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, LC_ALL: 'C' },
  });
  if (result.error !== undefined || result.status !== 0)
    throw classifyHelper(callCause('compiler', 'cc', result), since);
  return (compiler = result.stderr);
}

/**
 * Refuses a folder that is a link, reached under another path, not owned by the user, or writable
 * by its group or others.
 */
export function checkPrivateFolder(folder: string): void {
  const entry = lstatSync(folder);
  if (
    !entry.isDirectory() ||
    realpathSync.native(folder) !== folder ||
    entry.uid !== process.getuid!() ||
    (entry.mode & 0o022) !== 0
  )
    throw new Error('not owned by the user alone, or writable by others: ' + folder);
}

/** The Linux keeper, built from its embedded C source with the local `cc`. */
export const posixBuilder: HelperBuilder = {
  variant: `linux-${process.arch}`,
  executable: 'keeper',
  identity: () => JSON.stringify([keeperSource, compilerIdentity(), flags]),
  createFolder: (folder) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  },
  // A folder this process creates is the user's.
  ownFolder: () => {},
  checkFolder: checkPrivateFolder,
  build(temporary) {
    const output = join(temporary, 'keeper');
    const since = Date.now();
    const result = spawnSync('cc', [...flags, '-o', output], {
      input: keeperSource,
      encoding: 'utf8',
      timeout: 30000,
    });
    // The compiler's own report travels with the failure: missing, refused, stopped or failing.
    if (result.error !== undefined || result.status !== 0)
      throw classifyHelper(callCause('compile', 'cc', result), since);
    return output;
  },
  verify(file) {
    // Without a job's arguments the keeper starts nothing and exits with 2.
    const since = Date.now();
    const result = spawnSync(file, [], { encoding: 'utf8', timeout: 5000 });
    if (result.error !== undefined || result.status !== 2)
      throw classifyHelper(callCause('verify', file, result), since);
  },
};

/** The current keeper version for this user, provisioned in the helper store. */
export function prepare(): HelperArtifact {
  return provisionHelper(posixBuilder);
}
