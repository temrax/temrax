// Spending permission is local to the review store. Neither a grant nor its claim
// can be published as an approval of the change.
import { parseRoundGrant, type RoundGrant } from '@temrax/schema/governance';
import { canonicalJson, sha256 } from './canonical.ts';
import {
  addToStore,
  checkStoreChain,
  checkStoreHistory,
  checkStoreRef,
  readStoreEntries,
  readStoreTip,
  type DigestStore,
} from './digest-store.ts';
import { blobContents, type GitRepository } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

export const roundGrantRef = 'refs/temrax/review-rounds';
const message = 'temrax review-round-grant';
const broken = 'governance_store_broken';
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function permission(record: RoundGrant) {
  return sha256(canonicalJson({ ...record, claim: null }));
}

async function read(store: DigestStore, tip: string | null, entries: ReadonlyMap<string, string>) {
  const byLink = new Map<string, RoundGrant>();
  const spent = new Set<string>();
  if (tip !== null) {
    await checkStoreChain(store, tip, message, broken);
    await checkStoreHistory(store, tip, entries, broken);
    const blobs = await blobContents(store, [...entries.values()]);
    for (const [name, blob] of entries) {
      const text = decoder.decode(blobs.get(blob)!);
      const record = parseRoundGrant(text);
      if (sha256(text) !== name || canonicalJson(record) !== text) throw new VerifyRefusal(broken);
      if (record.claim !== null) {
        if (record.claim !== permission(record) || !entries.has(record.claim))
          throw new VerifyRefusal(broken);
        spent.add(record.claim);
      } else
        for (const link of record.links) {
          if (byLink.has(link)) throw new VerifyRefusal(broken);
          byLink.set(link, record);
        }
    }
  }
  return (links: readonly string[]) => {
    const found = new Set(
      links.map((link) => byLink.get(link)).filter((item) => item !== undefined),
    );
    const grant = [...found][0];
    if (!grant) return null;
    if (found.size > 1 || spent.has(permission(grant))) return 'unavailable' as const;
    return grant;
  };
}

export async function findRoundGrant(repo: GitRepository, links: readonly string[]) {
  const store = { ...repo, ref: roundGrantRef };
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (!tip) return null;
  return (await read(store, tip, await readStoreEntries(store, tip, broken)))(links);
}

/** Recheck on every compare-and-set retry. Even two identical claims cannot both succeed. */
export async function writeRoundGrant(
  repo: GitRepository,
  grant: RoundGrant,
  action: 'authorize' | 'claim',
) {
  const store = { ...repo, ref: roundGrantRef };
  if (grant.claim !== null) throw new VerifyRefusal(broken);
  const claim = action === 'claim' ? permission(grant) : null;
  const text = canonicalJson({ ...grant, claim });
  parseRoundGrant(text);
  await addToStore(store, {
    texts: [text],
    message,
    broken,
    admit: async (tip, entries) => {
      const existing = (await read(store, tip, entries))(grant.links);
      if (
        claim === null
          ? existing !== null
          : !existing || existing === 'unavailable' || permission(existing) !== claim
      )
        throw new VerifyRefusal('store_conflict');
    },
  });
  return sha256(text);
}
