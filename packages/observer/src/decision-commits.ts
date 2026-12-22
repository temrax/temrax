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
  recordTimes,
  refName,
} from './local-git.ts';

/** The local store of gate decision records (`governanceRefs['gate-decision']` of the schema). */
export const DECISION_STORE = 'refs/temrax/decisions';

/** What a required gate's decision to merge proves about the merged tree. */
export interface MergeProof {
  readonly base: string;
  readonly tree: string;
  /** The digest of the test result the gate counted. */
  readonly verify: string;
  /** The gate counted at least one required review. */
  readonly reviewed: boolean;
}

export interface GateDecisionFacts {
  readonly pullRequest: number;
  readonly head: string;
  /** `null`: the gate only observed, or it blocked. */
  readonly merge: MergeProof | null;
}

/**
 * The exact reader of a gate decision record, given by the caller (the entry layer holds the
 * schema's governance reader), or `null` for a record it refuses.
 */
export type DecisionReader = (text: string) => GateDecisionFacts | null;

export interface StoredDecision extends GateDecisionFacts {
  /** SHA-256 of the record, its name in the store. */
  readonly digest: string;
  /** When the store took the record; the record itself holds no time. */
  readonly decidedAt: string | null;
}

export interface StoredDecisions {
  readonly decisions: readonly StoredDecision[];
  /** Records the reader refused (not named by their digest, or refused by the record reader). */
  readonly refused: number;
}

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

/** The gate decisions of the local store. No store holds none. */
export async function readDecisions(
  repository: string,
  read: DecisionReader,
): Promise<StoredDecisions> {
  if (typeof read !== 'function') throw new TypeError('read must be a decision reader');
  const decisions: StoredDecision[] = [];
  let refused = 0;
  try {
    const times = await recordTimes(repository, DECISION_STORE);
    for await (const { digest, text } of storedRecords(repository, DECISION_STORE)) {
      // A record is read only under its own digest, by the exact reader of its kind.
      const decision = text === null ? null : read(text);
      if (decision === null || !fullId.test(decision.head)) refused += 1;
      else decisions.push({ ...decision, digest, decidedAt: times.get(digest) ?? null });
    }
  } catch (error) {
    if (error instanceof GitReadFailure) return { decisions: [], refused: 0 };
    throw error;
  }
  return { decisions, refused };
}

/**
 * The commits of decided heads, by delivery: every gate decision whose pull request the main line
 * merged binds its head, and each commit off the main line that head holds, to that merge's
 * delivery. A commit that two deliveries' heads hold binds to neither. A head whose commits Git no
 * longer has binds only itself. No decision, no binding: nothing is guessed.
 */
export async function readDecisionCommits(
  repository: string,
  input: {
    readonly merges: readonly DeliveryMerge[];
    readonly main: string;
    readonly decisions: readonly StoredDecision[];
  },
): Promise<ReadonlyMap<string, string>> {
  if (typeof input?.main !== 'string' || !refName.test(input.main))
    throw new TypeError('main must be a branch ref');
  // A head on the main line is no sign of work: every later branch and pull holds it too.
  // `readOutcomeWindows` binds its commits by when a worktree held them.
  const byPull = new Map(
    checkMerges(input.merges)
      .filter((merge) => !merge.decision?.headOnMain)
      .map((merge) => [merge.pullRequest, merge.delivery]),
  );
  const heads = new Map<string, Set<string>>();
  for (const { pullRequest, head } of input.decisions) {
    const delivery = byPull.get(pullRequest);
    if (delivery === undefined) continue;
    const deliveries = heads.get(head) ?? new Set<string>();
    deliveries.add(delivery);
    heads.set(head, deliveries);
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
  return commits;
}
