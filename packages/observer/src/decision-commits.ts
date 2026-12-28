// A head binds to its delivery through the gate decision record written at submit: the record names
// the pull request and its head, and the main line's merge of that pull request names the delivery.
// So windows and results keep their delivery after the branch is deleted and when the merge queue
// lands the head on a moved base, where no tree of the main line equals the head's.
import { createHash } from 'node:crypto';
import { checkMerges, type DeliveryMerge, type LandedHead } from './deliveries.ts';
import {
  fullId,
  GitReadFailure,
  knownCommits,
  offMainGraph,
  recordBlob,
  recordBlobs,
  recordStore,
  recordTimes,
  refName,
  storeRefExists,
  type CommitNode,
  type HostedProject,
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

export interface DirectDecisionFacts {
  readonly pullRequest: null;
  readonly head: string;
  readonly merge: MergeProof;
  readonly project: HostedProject;
  readonly target: string;
}

export interface GateDecisionFacts {
  readonly pullRequest: number;
  readonly head: string;
  /** `null`: the gate only observed, or it blocked. */
  readonly merge: MergeProof | null;
  /** What the gate said and the codes of its reasons, for a caller that shows them. */
  readonly said?: { readonly decision: string; readonly reasons: readonly string[] };
}

/**
 * The exact reader of a gate decision record, given by the caller (the entry layer holds the
 * schema's governance reader), or `null` for a record it refuses.
 */
export type DecisionReader = (text: string) => GateDecisionFacts | DirectDecisionFacts | null;

export interface StoredDecision extends GateDecisionFacts {
  /** SHA-256 of the record, its name in the store. */
  readonly digest: string;
  /** When the store took the record; the record itself holds no time. */
  readonly decidedAt: string | null;
}

export type StoredDirectDecision = DirectDecisionFacts &
  Pick<StoredDecision, 'digest' | 'decidedAt'>;

export interface StoredDecisions {
  readonly direct?: readonly StoredDirectDecision[];
  readonly decisions: readonly StoredDecision[];
  /** Records the reader refused (not named by their digest, or refused by the record reader). */
  readonly refused: number;
  /** `true` when the store exists but reading its history or blobs timed out. */
  readonly timedOut?: boolean;
  /** `true` when the store exists but could not be read cleanly. */
  readonly incomplete?: boolean;
  /** Raw store entries already read in this pass, reusable by another reader in the same run. */
  readonly raw?: readonly { readonly digest: string; readonly text: string | null }[];
}

const entryForm = /^100644 blob ([0-9a-f]{40}|[0-9a-f]{64})\t([0-9a-f]{64})$/u;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Only immutable blobs under their exact content address reach a record reader.
 * A damaged entry cannot take healthy siblings out of collection. */
export async function* storedRecords(repository: string, ref: string) {
  const listing = await recordStore(repository, ref);
  const parsed: (
    | { readonly kind: 'bad'; readonly digest: string }
    | { readonly kind: 'blob'; readonly blobId: string; readonly digest: string }
  )[] = [];
  const blobIds: string[] = [];
  for (const line of listing.split('\n')) {
    if (line === '') continue;
    const entry = entryForm.exec(line);
    if (!entry) {
      parsed.push({ kind: 'bad', digest: sha256(line) });
      continue;
    }
    parsed.push({ kind: 'blob', blobId: entry[1]!, digest: entry[2]! });
    blobIds.push(entry[1]!);
  }
  let texts: (string | null)[] | null = null;
  if (blobIds.length > 0) {
    try {
      texts = [...(await recordBlobs(repository, blobIds))];
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      texts = [];
      for (const blobId of blobIds) {
        try {
          texts.push(await recordBlob(repository, blobId));
        } catch (singleError) {
          if (!(singleError instanceof GitReadFailure)) throw singleError;
          texts.push(null);
        }
      }
    }
  }
  let blobIndex = 0;
  for (const item of parsed) {
    if (item.kind === 'bad') {
      yield { digest: item.digest, text: null };
      continue;
    }
    const text = texts === null ? null : (texts[blobIndex] ?? null);
    blobIndex += 1;
    yield {
      digest: item.digest,
      text: text !== null && sha256(text) === item.digest ? text : null,
    };
  }
}

/** The gate decisions of the local store. No store holds none; a timeout or failed read of an existing store is reported. */
export async function readDecisions(
  repository: string,
  read: DecisionReader,
  options?: { readonly timeoutMs?: number; readonly git?: string },
): Promise<StoredDecisions> {
  if (typeof read !== 'function') throw new TypeError('read must be a decision reader');
  const decisions: StoredDecision[] = [];
  const direct: StoredDirectDecision[] = [];
  const raw: { readonly digest: string; readonly text: string | null }[] = [];
  let refused = 0;
  try {
    const times = await recordTimes(repository, DECISION_STORE, options?.timeoutMs, options?.git);
    for await (const entry of storedRecords(repository, DECISION_STORE)) {
      raw.push(entry);
      const { digest, text } = entry;
      // A record is read only under its own digest, by the exact reader of its kind.
      const decision = text === null ? null : read(text);
      if (decision === null || !fullId.test(decision.head)) refused += 1;
      else if (decision.pullRequest === null)
        direct.push({ ...decision, digest, decidedAt: times.get(digest) ?? null });
      else decisions.push({ ...decision, digest, decidedAt: times.get(digest) ?? null });
    }
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    if (error.timedOut) return { decisions: [], refused: 0, timedOut: true, incomplete: true };
    const exists = await storeRefExists(repository, DECISION_STORE).catch(() => true);
    if (!exists) return { decisions: [], refused: 0 };
    return { decisions: [], refused: 0, incomplete: true };
  }
  return { decisions, refused, raw, ...(direct.length ? { direct } : {}) };
}

/**
 * Those of the heads whose pull request is on the main line, each with its delivery. A stored gate
 * decision names a head, and so does the reference that somebody fetched from GitHub.
 */
export function decidedHeads(
  merges: readonly DeliveryMerge[],
  decisions: readonly LandedHead[],
): readonly (LandedHead & { readonly delivery: string })[] {
  // A head on the main line is no sign of work: every later branch and pull holds it too.
  // `readOutcomeWindows` binds its commits by when a worktree held them.
  const byPull = new Map(
    checkMerges(merges)
      .filter((merge) => !merge.decision?.headOnMain)
      .map((merge) => [merge.pullRequest, merge.delivery]),
  );
  return decisions.flatMap(({ pullRequest, head }) => {
    const delivery = byPull.get(pullRequest);
    return delivery === undefined ? [] : [{ head, pullRequest, delivery }];
  });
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
    readonly decisions: readonly LandedHead[];
  },
): Promise<ReadonlyMap<string, string>> {
  if (typeof input?.main !== 'string' || !refName.test(input.main))
    throw new TypeError('main must be a branch ref');
  const heads = new Map<string, Set<string>>();
  for (const { head, delivery } of decidedHeads(input.merges, input.decisions)) {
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
  const headList = [...heads.keys()];
  const known = headList.length > 0 ? await knownCommits(repository, headList) : new Set<string>();
  const knownHeads = headList.filter((head) => known.has(head));
  const graph = new Map<string, CommitNode>();
  if (knownHeads.length > 0) {
    try {
      for (const [id, node] of await offMainGraph(repository, knownHeads, input.main))
        graph.set(id, node);
    } catch (error) {
      if (!(error instanceof GitReadFailure)) throw error;
      for (const head of knownHeads) {
        try {
          for (const [id, node] of await offMainGraph(repository, [head], input.main))
            graph.set(id, node);
        } catch (singleError) {
          if (!(singleError instanceof GitReadFailure)) throw singleError;
        }
      }
    }
  }
  for (const [head, deliveries] of heads) {
    bind(head, deliveries);
    if (!graph.has(head)) continue;
    const seen = new Set<string>([head]);
    const stack: string[] = [head];
    while (stack.length > 0) {
      const current = stack.pop()!;
      const node = graph.get(current);
      if (!node) continue;
      for (const parent of node.parents) {
        if (!graph.has(parent) || seen.has(parent)) continue;
        seen.add(parent);
        bind(parent, deliveries);
        stack.push(parent);
      }
    }
  }
  const commits = new Map<string, string>();
  for (const [commit, deliveries] of bound)
    if (deliveries.size === 1) commits.set(commit, [...deliveries][0]!);
  return commits;
}
