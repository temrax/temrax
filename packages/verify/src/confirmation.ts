// The confirmation of stage 1b (REQ-VERIFY-024, `docs/design/verify-contracts.md`, "The
// confirmation"): the architect confirms the scaffold of the merge the launcher predicts for a pull
// request, before the enqueue, in a version-2 plan approval that names the request's subject. This
// module forms that merge and judges the change against the contract's scope; the command plans,
// counts and stores as `approve` does.
import type { ContractHead, PlanSubject } from '@temrax/schema/verify';
import { readApproval, type ApprovalStore } from './approval-store.ts';
import { checkStoreRef, readStoreBlob, readStoreEntries, readStoreTip } from './digest-store.ts';
import {
  changedPaths,
  decodeText,
  gitText,
  objectIdPattern,
  resolveCommit,
  runGit,
  type GitRepository,
} from './git.ts';
import { VerifyRefusal } from './refusal.ts';
import { scopeCovers } from './scope.ts';

/** The merge of a pull request's head into its base, as the queue would form it. */
export interface PredictedMerge {
  /** The base B′ and the head H, full object IDs. */
  readonly base: string;
  readonly head: string;
  /** T′: the tree of the merge. */
  readonly tree: string;
  /** M′: a commit with the parents B′ and H that names T′; the scaffold binds it. */
  readonly commit: string;
}

const broken = 'approval_store_broken';

const MESSAGE = new TextEncoder().encode('temrax predicted merge\n');

/**
 * Forms the predicted merge in `target`: the tree `git merge-tree --write-tree` gives for the base
 * and the head, and a commit of it with the fixed identity of this module. `null` when the two do
 * not merge cleanly: a conflict has no tree to confirm.
 */
export async function predictedMerge(
  target: GitRepository,
  base: string,
  head: string,
): Promise<PredictedMerge | null> {
  if (!objectIdPattern.test(base) || !objectIdPattern.test(head))
    throw new VerifyRefusal('unresolvable_source');
  // Both must be commits of the repository: Git's merge answers a missing object like a conflict.
  if ((await resolveCommit(target, base)) !== base || (await resolveCommit(target, head)) !== head)
    throw new VerifyRefusal('unresolvable_source');
  const merged = await runGit(target, ['merge-tree', '--write-tree', '--no-messages', base, head]);
  if (merged.code === 1) return null;
  if (merged.code !== 0) throw new VerifyRefusal('git_failed');
  const tree = decodeText(merged.stdout).split('\n')[0]!.trim();
  if (!objectIdPattern.test(tree)) throw new VerifyRefusal('git_failed');
  const commit = (
    await gitText(target, ['commit-tree', tree, '-p', base, '-p', head], MESSAGE)
  ).trim();
  if (!objectIdPattern.test(commit)) throw new VerifyRefusal('git_failed');
  return { base, head, tree, commit };
}

/** The changed paths of the merge that lie outside the contract's scope, sorted. */
export async function pathsOutsideScope(
  target: GitRepository,
  merge: PredictedMerge,
  contract: ContractHead,
): Promise<string[]> {
  const changed = await changedPaths(target, merge.base, merge.commit);
  return changed.filter((path) => !scopeCovers(contract.scope, path));
}

/**
 * The tree of the merge of `head` into `base`, without a commit: `null` for a conflict. Both must
 * be commits of the repository.
 */
export async function mergeTree(
  target: GitRepository,
  base: string,
  head: string,
): Promise<string | null> {
  if (!objectIdPattern.test(base) || !objectIdPattern.test(head))
    throw new VerifyRefusal('unresolvable_source');
  if ((await resolveCommit(target, base)) !== base || (await resolveCommit(target, head)) !== head)
    throw new VerifyRefusal('unresolvable_source');
  const merged = await runGit(target, ['merge-tree', '--write-tree', '--no-messages', base, head]);
  if (merged.code === 1) return null;
  if (merged.code !== 0) throw new VerifyRefusal('git_failed');
  const tree = decodeText(merged.stdout).split('\n')[0]!.trim();
  if (!objectIdPattern.test(tree)) throw new VerifyRefusal('git_failed');
  return tree;
}

/**
 * The digests of the stored confirmations of `subject` under `contract` (the contract head's
 * digest), sorted: version-2 plan approvals whose subject is exactly this base, head and tree.
 * Every stored record is read exactly; a record the store's readers refuse refuses.
 */
export async function storedConfirmations(
  store: ApprovalStore,
  subject: PlanSubject,
  contract: string,
): Promise<string[]> {
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return [];
  const found: string[] = [];
  for (const [digest, blob] of await readStoreEntries(store, tip, broken)) {
    const text = decodeText(await readStoreBlob(store, digest, blob));
    // Only an approval of version 2 can confirm; other records are skipped by their kind, and a
    // candidate is then read exactly.
    const shape: unknown = JSON.parse(text);
    const { kind, schemaVersion } = shape as { kind?: unknown; schemaVersion?: unknown };
    if (kind !== 'plan-approval' || schemaVersion !== 2) continue;
    const approval = await readApproval(store, digest);
    if (
      approval !== null &&
      approval.schemaVersion === 2 &&
      approval.subject.base === subject.base &&
      approval.subject.head === subject.head &&
      approval.subject.tree === subject.tree &&
      approval.binding.contract === contract
    )
      found.push(digest);
  }
  return found.sort();
}
