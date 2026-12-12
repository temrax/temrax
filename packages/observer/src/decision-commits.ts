// A head binds to its delivery through the gate decision record written at submit: the record names
// the pull request and its head, and the main line's merge of that pull request names the delivery.
// So windows and results keep their delivery after the branch is deleted and when the merge queue
// lands the head on a moved base, where no tree of the main line equals the head's.
import { createHash } from 'node:crypto';
import { checkMerges, type DeliveryMerge } from './deliveries.ts';
import {
  commitsOffMain,
  fullId,
  GitReadFailure,
  recordBlob,
  recordStore,
  refName,
} from './local-git.ts';

/** The local store of gate decision records (`governanceRefs['gate-decision']` of the schema). */
export const DECISION_STORE = 'refs/temrax/decisions';

/**
 * The exact reader of a gate decision record, given by the caller (the entry layer holds the
 * schema's governance reader): the pull request and head the record names, or `null` for a record
 * it refuses.
 */
export type DecisionReader = (
  text: string,
) => { readonly pullRequest: number; readonly head: string } | null;

const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/u;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Only immutable blobs under their exact content address reach a record reader.
 * A damaged entry cannot take healthy siblings out of collection. */
export async function* storedRecords(repository: string, ref: string) {
  const listing = await recordStore(repository, ref);
  for (const line of listing.split('\n')) {
    if (line === '') continue;
    const entry = entryForm.exec(line);
    if (!entry) {
      yield { digest: sha256(line), text: null };
      continue;
    }
    const digest = entry[2]!;
    try {
      const text = await recordBlob(repository, entry[1]!);
      yield { digest, text: sha256(text) === digest ? text : null };
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      yield { digest, text: null };
    }
  }
}

export interface DecisionCommits {
  /** Each commit off the main line that a decided head holds, with the one delivery it serves. */
  readonly commits: ReadonlyMap<string, string>;
  /** Records the reader refused (not named by their digest, or refused by the record reader). */
  readonly refused: number;
}

/**
 * The commits of decided heads, by delivery: every gate decision record of the local store whose
 * pull request the main line merged binds its head, and each commit off the main line that head
 * holds, to that merge's delivery. A commit that two deliveries' heads hold binds to neither. A
 * head whose commits Git no longer has binds only itself. No store, no binding: nothing is guessed.
 */
export async function readDecisionCommits(
  repository: string,
  input: {
    readonly merges: readonly DeliveryMerge[];
    readonly main: string;
    readonly read: DecisionReader;
  },
): Promise<DecisionCommits> {
  if (typeof input?.read !== 'function') throw new TypeError('read must be a decision reader');
  if (typeof input?.main !== 'string' || !refName.test(input.main))
    throw new TypeError('main must be a branch ref');
  const byPull = new Map(
    checkMerges(input.merges).map((merge) => [merge.pullRequest, merge.delivery]),
  );
  const heads = new Map<string, Set<string>>();
  let refused = 0;
  try {
    for await (const { text } of storedRecords(repository, DECISION_STORE)) {
      // A record is read only under its own digest, by the exact reader of its kind.
      const record = text === null ? null : input.read(text);
      if (record === null || !fullId.test(record.head)) {
        refused += 1;
        continue;
      }
      const delivery = byPull.get(record.pullRequest);
      if (delivery === undefined) continue;
      const deliveries = heads.get(record.head) ?? new Set<string>();
      deliveries.add(delivery);
      heads.set(record.head, deliveries);
    }
  } catch (error) {
    if (error instanceof GitReadFailure) return { commits: new Map(), refused: 0 };
    throw error;
  }
  const bound = new Map<string, Set<string>>();
  const bind = (commit: string, deliveries: ReadonlySet<string>) => {
    const known = bound.get(commit) ?? new Set<string>();
    for (const delivery of deliveries) known.add(delivery);
    bound.set(commit, known);
  };
  for (const [head, deliveries] of heads) {
    bind(head, deliveries);
    let held: string;
    try {
      held = await commitsOffMain(repository, [head], input.main);
    } catch (error) {
      if (error instanceof GitReadFailure) continue;
      throw error;
    }
    for (const line of held.split('\n')) {
      const commit = line.split('\0')[0];
      if (commit) bind(commit, deliveries);
    }
  }
  const commits = new Map<string, string>();
  for (const [commit, deliveries] of bound)
    if (deliveries.size === 1) commits.set(commit, [...deliveries][0]!);
  return { commits, refused };
}
