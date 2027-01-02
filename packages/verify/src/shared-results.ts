// The shared results of a project's landed changes, in the form of the other stores: one commit chain
// under one ref, one blob per record. Anybody who may push can write to the server's ref, so nothing
// read here is a proof, and no gate reads it.
import {
  canonicalSharedResultText,
  GovernanceRecordRefusal,
  parseSharedResult,
  type SharedResult,
} from '@temrax/schema/governance';
import { sharedResultRef } from '@temrax/schema/config';
import { sha256 } from './canonical.ts';
import {
  addToStore,
  forEachStoreBlob,
  readStoreSnapshot,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import type { GitRepository } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

/** On the server, and in a clone the copy of what the server had when it was last asked. */
export { sharedResultRef };
const message = 'temrax shared-result';
const broken = 'governance_store_broken';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface SharedResults {
  /** The commit that the ref names, `null` when there is none or the store is not in its form. */
  readonly tip: string | null;
  readonly results: readonly SharedResult[];
  /** Something under the ref could not be read: the whole store, or single records of it. */
  readonly unreadable: boolean;
}

/**
 * Every record that reads exactly. One that does not is left out and never stops the others, but a
 * chain of another form holds nothing. Up to `confirmedTip` the history was read before.
 */
export async function readSharedResults(
  repository: GitRepository,
  { ref = sharedResultRef, confirmedTip = null as string | null } = {},
): Promise<SharedResults> {
  const store: DigestStore = { ...repository, ref };
  const results: SharedResult[] = [];
  let unreadable = false;
  try {
    const { tip, entries } = await readStoreSnapshot(store, message, broken, { confirmedTip });
    await forEachStoreBlob(store, [...entries.keys()].sort(), entries, (digest, bytes) => {
      try {
        if (sha256(bytes) !== digest) throw new VerifyRefusal('forged_record');
        results.push(parseSharedResult(decoder.decode(bytes)));
      } catch (error) {
        if (
          !(error instanceof GovernanceRecordRefusal) &&
          !(error instanceof VerifyRefusal) &&
          !(error instanceof TypeError)
        )
          throw error;
        unreadable = true;
      }
    });
    return { tip, results, unreadable };
  } catch (error) {
    if (!(error instanceof VerifyRefusal)) throw error;
    return { tip: null, results: [], unreadable: true };
  }
}

/**
 * This clone's copy. Its chain was checked when it was fetched, so only the records are read again:
 * the whole history of some thousand landings takes seconds.
 */
export async function readSharedCopy(repository: GitRepository): Promise<SharedResults> {
  const tip = await readStoreTip({ ...repository, ref: sharedResultRef }, broken).catch(
    (error: unknown) => {
      if (error instanceof VerifyRefusal) return null;
      throw error;
    },
  );
  return readSharedResults(repository, { confirmedTip: tip });
}

/** Adds results on top of what the ref holds. One that stands there already changes nothing. */
export async function addSharedResults(
  repository: GitRepository,
  ref: string,
  results: readonly SharedResult[],
): Promise<void> {
  const texts = results.map((result) => {
    const text = canonicalSharedResultText(result);
    parseSharedResult(text);
    return text;
  });
  await addToStore({ ...repository, ref }, { texts, message, broken });
}
