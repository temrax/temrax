// The confirmation of stage 1b (REQ-VERIFY-024, `docs/design/verify-contracts.md`, "The
// confirmation"): the architect confirms the scaffold of the merge the launcher predicts for a pull
// request, before the enqueue, in a plan approval that names the request's subject. This
// module forms that merge and judges the change against the contract's scope; the command plans,
// counts and stores as `approve` does.
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ContractHead,
  PlanSubject,
  VerifyRecordKind,
  VerifyRecords,
} from '@temrax/schema/verify';
import type { EffectiveConfig } from '@temrax/core/config';
import { isConfirmation } from './approval.ts';
import { type ApprovalStore } from './approval-store.ts';
import { readCanonicalRecord } from './canonical.ts';
import { checkStoreRef, readStoreBlob, readStoreEntries, readStoreTip } from './digest-store.ts';
import {
  changedPaths,
  commonDirectory,
  decodeText,
  gitText,
  objectContent,
  objectIdPattern,
  resolveCommit,
  runGit,
  untrustedConfigurationKeys,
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

/** The kinds of record an approval store holds (`storeApproval`). */
const STORE_KINDS: ReadonlySet<string> = new Set<VerifyRecordKind>([
  'contract-head',
  'base-plan',
  'plan-scaffold',
  'plan-approval',
]);

/**
 * Checks what a merge is formed from: the repository's own configuration holds no key that starts a
 * program or moves a path (checked before Git reads anything else of it), and both IDs name commits.
 */
async function checkSources(target: GitRepository, base: string, head: string) {
  if (!objectIdPattern.test(base) || !objectIdPattern.test(head))
    throw new VerifyRefusal('unresolvable_source');
  if ((await untrustedConfigurationKeys(target)).length > 0)
    throw new VerifyRefusal('unsafe_git_configuration');
  // Both must be commits of the repository: Git's merge answers a missing object like a conflict.
  if ((await resolveCommit(target, base)) !== base || (await resolveCommit(target, head)) !== head)
    throw new VerifyRefusal('unresolvable_source');
}

/**
 * Runs `use` in a scratch repository of this module below the system's temporary folder: bare, with
 * the object format of `target`, reading `target`'s objects through its alternates and writing its
 * own. It holds no configuration, attributes, refs or replace objects of `target`, so a merge formed
 * in it is Git's own merge of the two commits and writes nothing into `target`. The folder is removed
 * on every path, a failure while it is built included.
 */
async function inScratch<T>(
  target: GitRepository,
  use: (scratch: GitRepository, folder: string) => Promise<T>,
): Promise<T> {
  const objects = join(await commonDirectory(target), 'objects');
  const format = (await gitText(target, ['rev-parse', '--show-object-format'])).trim();
  if (format !== 'sha1' && format !== 'sha256') throw new VerifyRefusal('git_failed');
  const folder = await mkdtemp(join(tmpdir(), 'temrax-merge-'));
  try {
    await mkdir(join(folder, 'refs'));
    await mkdir(join(folder, 'objects', 'info'), { recursive: true });
    await writeFile(join(folder, 'HEAD'), 'ref: refs/heads/none\n');
    await writeFile(
      join(folder, 'config'),
      format === 'sha256'
        ? '[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n'
        : '[core]\n\trepositoryformatversion = 0\n\tbare = true\n',
    );
    await writeFile(join(folder, 'objects', 'info', 'alternates'), `${objects}\n`);
    return await use({ repository: folder, git: target.git }, folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** The tree of the merge in `scratch`, or `null` for a conflict. */
async function scratchMerge(scratch: GitRepository, base: string, head: string) {
  const merged = await runGit(scratch, ['merge-tree', '--write-tree', '--no-messages', base, head]);
  if (merged.code === 1) return null;
  if (merged.code !== 0) throw new VerifyRefusal('git_failed');
  const tree = decodeText(merged.stdout).split('\n')[0]!.trim();
  if (!objectIdPattern.test(tree)) throw new VerifyRefusal('git_failed');
  return tree;
}

/** The objects `scratch` wrote itself: its loose objects (a pack it should never write refuses). */
async function ownObjects(scratch: string): Promise<string[]> {
  const objects = join(scratch, 'objects');
  const found: string[] = [];
  for (const entry of await readdir(objects, { withFileTypes: true })) {
    if (entry.name === 'info') continue;
    if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name))
      throw new VerifyRefusal('git_failed');
    for (const file of await readdir(join(objects, entry.name))) {
      const object = entry.name + file;
      if (!objectIdPattern.test(object)) throw new VerifyRefusal('git_failed');
      found.push(object);
    }
  }
  return found.sort();
}

/**
 * Forms the predicted merge: the tree `git merge-tree --write-tree` gives for the base and the head
 * in a scratch repository, and a commit of it with the fixed identity of this module, whose objects
 * are then written into `target` (only here, and only for a clean merge). `null` when the two do not
 * merge cleanly: a conflict has no tree to confirm, and nothing is written into `target`.
 */
export async function predictedMerge(
  target: GitRepository,
  base: string,
  head: string,
): Promise<PredictedMerge | null> {
  await checkSources(target, base, head);
  return inScratch(target, async (scratch, folder) => {
    const tree = await scratchMerge(scratch, base, head);
    if (tree === null) return null;
    const commit = (
      await gitText(scratch, ['commit-tree', tree, '-p', base, '-p', head], MESSAGE)
    ).trim();
    if (!objectIdPattern.test(commit)) throw new VerifyRefusal('git_failed');
    // Each object the merge made is written into the repository by its type and bytes, and must
    // come out under the same name.
    for (const object of await ownObjects(folder)) {
      const content = await objectContent(scratch, object);
      if (content === null || !['blob', 'tree', 'commit'].includes(content.type))
        throw new VerifyRefusal('git_failed');
      const written = (
        await gitText(
          target,
          ['hash-object', '-w', '--no-filters', '-t', content.type, '--stdin'],
          content.bytes,
        )
      ).trim();
      if (written !== object) throw new VerifyRefusal('git_failed');
    }
    return { base, head, tree, commit };
  });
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
 * be commits of the repository. It is formed in a scratch repository and writes nothing into
 * `target`.
 */
export async function mergeTree(
  target: GitRepository,
  base: string,
  head: string,
): Promise<string | null> {
  await checkSources(target, base, head);
  return inScratch(target, (scratch) => scratchMerge(scratch, base, head));
}

/** The kind a stored text names; a text that is no JSON object naming a kind of the store refuses. */
function storedKind(text: string): VerifyRecordKind {
  let shape: unknown;
  try {
    shape = JSON.parse(text);
  } catch {
    throw new VerifyRefusal('forged_record');
  }
  const kind =
    typeof shape === 'object' && shape !== null && !Array.isArray(shape)
      ? (shape as { kind?: unknown }).kind
      : undefined;
  if (typeof kind !== 'string' || !STORE_KINDS.has(kind)) throw new VerifyRefusal('forged_record');
  return kind as VerifyRecordKind;
}

/**
 * The digests of the stored confirmations of `subject` under `contract` (the contract head's
 * digest), sorted: plan approvals whose subject is exactly this base, head and tree.
 * Every stored record is read exactly; a record the store's readers refuse refuses (`forged_record`).
 */
export async function storedConfirmations(
  store: ApprovalStore,
  subject: PlanSubject,
  contract: string,
  config?: EffectiveConfig,
): Promise<string[]> {
  await checkStoreRef(store, broken);
  const tip = await readStoreTip(store, broken);
  if (tip === null) return [];
  const found: string[] = [];
  for (const [digest, blob] of await readStoreEntries(store, tip, broken)) {
    const text = decodeText(await readStoreBlob(store, digest, blob));
    // Every stored record is read exactly as the record of its kind, whatever its version: a
    // record the reader refuses refuses the whole lookup, never a quiet skip.
    const kind = storedKind(text);
    let record;
    try {
      record = readCanonicalRecord(text, kind);
    } catch (error) {
      if (error instanceof VerifyRefusal) throw new VerifyRefusal('forged_record');
      throw error;
    }
    if (kind !== 'plan-approval') continue;
    const approval = record as VerifyRecords['plan-approval'];
    if (
      isConfirmation(approval, config) &&
      approval.subject.base === subject.base &&
      approval.subject.head === subject.head &&
      approval.subject.tree === subject.tree &&
      approval.binding.contract === contract
    )
      found.push(digest);
  }
  return found.sort();
}
