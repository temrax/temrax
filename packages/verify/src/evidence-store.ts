// The local destination of the evidence store (REQ-VERIFY-018, record 0008 decision 5):
// content-addressed files in a folder of the user's state, never inside a candidate. A file is
// written under a temporary name and renamed into place, so a reader sees all of its bytes or none;
// there is no update and no delete. Readers re-hash what they get (`readEvidence` of core).
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { EvidenceStore } from '@temrax/core/evidence';
import { sha256 } from './canonical.ts';

const digestPattern = /^[0-9a-f]{64}$/u;

/** Whether the entry is an ordinary file with exactly the bytes of `digest`. It throws when nothing is there. */
const holds = (file: string, digest: string) =>
  lstatSync(file).isFile() && sha256(readFileSync(file)) === digest;

/** The evidence store in the absolute folder `root`, created on first use. */
export function localEvidenceStore(root: string): EvidenceStore {
  if (!isAbsolute(root)) throw new TypeError('The evidence folder must be absolute');
  const fileOf = (digest: string) => join(root, digest.slice(0, 2), digest);
  return Object.freeze<EvidenceStore>({
    destination: 'local',
    async put(bytes) {
      const digest = sha256(bytes);
      const file = fileOf(digest);
      mkdirSync(join(root, digest.slice(0, 2)), { recursive: true, mode: 0o700 });
      try {
        // An entry that is there already must be exactly these bytes.
        if (holds(file, digest)) return digest;
        throw new Error('evidence-entry-damaged');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const temporary = join(root, digest.slice(0, 2), `.${digest}.${randomUUID()}`);
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 });
      try {
        renameSync(temporary, file);
      } catch (error) {
        rmSync(temporary, { force: true });
        // Two runs may put the same bytes at the same moment. Windows then refuses the second rename.
        let there = false;
        try {
          there = holds(file, digest);
        } catch {
          // Nothing readable is there: the refusal of the rename is the answer.
        }
        if (!there) throw error;
      }
      return digest;
    },
    async get(digest) {
      if (typeof digest !== 'string' || !digestPattern.test(digest)) return null;
      try {
        if (!lstatSync(fileOf(digest)).isFile()) return null;
        return new Uint8Array(readFileSync(fileOf(digest)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
  });
}
