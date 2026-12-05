// The CI-artifact destination of the evidence store (REQ-VERIFY-018, record 0008 decision 5).
// Inside the CI job, evidence goes content-addressed into `<folder>/evidence/` and the shard's
// result into `<folder>/manifest.json`; the workflow uploads the folder as the shard's artifact,
// and collection reads it back in memory (`archive.ts`). A file is written under a temporary name
// and renamed into place; there is no update and no delete.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { EvidenceStore } from '@temrax/core/evidence';
import { parseCiRecord } from '@temrax/schema/ci';
import { manifestName } from './archive.ts';

const digestPattern = /^[0-9a-f]{64}$/u;
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function writeOnce(folder: string, name: string, bytes: Uint8Array): void {
  const file = join(folder, name);
  const temporary = join(folder, `.${name}.${randomUUID()}`);
  writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
  try {
    // A rename never replaces here: the caller proved the name free or equal before.
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function existing(file: string): Uint8Array | null {
  try {
    if (!lstatSync(file).isFile()) throw new Error('artifact-entry-damaged');
    return new Uint8Array(readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** The evidence store of one shard's artifact folder `folder` (absolute), created on first use. */
export function artifactEvidenceStore(folder: string): EvidenceStore {
  if (!isAbsolute(folder)) throw new TypeError('The artifact folder must be absolute');
  const evidence = join(folder, 'evidence');
  return Object.freeze<EvidenceStore>({
    destination: 'ci-artifact',
    async put(bytes) {
      const digest = sha256(bytes);
      mkdirSync(evidence, { recursive: true, mode: 0o700 });
      const present = existing(join(evidence, digest));
      if (present !== null) {
        // An entry that is there already must be exactly these bytes.
        if (sha256(present) !== digest) throw new Error('artifact-entry-damaged');
        return digest;
      }
      writeOnce(evidence, digest, bytes);
      return digest;
    },
    async get(digest) {
      if (typeof digest !== 'string' || !digestPattern.test(digest)) return null;
      return existing(join(evidence, digest));
    },
  });
}

/**
 * Writes the shard's result as `manifest.json` of the artifact folder, once. The text must read as
 * a `ci-shard-result` record and every digest it names must already be in the folder's evidence.
 */
export function writeShardResult(folder: string, text: string): void {
  if (!isAbsolute(folder)) throw new TypeError('The artifact folder must be absolute');
  const result = parseCiRecord(text, 'ci-shard-result');
  for (const { evidence } of result.obligations)
    for (const digest of evidence) {
      const bytes = existing(join(folder, 'evidence', digest));
      if (bytes === null || sha256(bytes) !== digest) throw new Error('artifact-evidence-missing');
    }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (existing(join(folder, manifestName)) !== null) throw new Error('artifact-manifest-written');
  writeOnce(folder, manifestName, new TextEncoder().encode(text));
}
