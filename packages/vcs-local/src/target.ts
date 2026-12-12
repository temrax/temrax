// The bare repository has one target. A team run here emulates the sole writer of
// REQ-GATE-017. Git compares the request, target and lock in one ref transaction.
import { randomBytes } from 'node:crypto';
import {
  AdapterRefusal,
  type MergeCandidate,
  type MergeResult,
  type RevisionPair,
  type WithMergeLock,
} from '@temrax/core/vcs';
import { checked, git, refValue } from './git.ts';
import { boundSnapshot, isObjectId, pullRef, writeTree } from './record.ts';

export const main = 'refs/heads/main';
export const mergeLock = 'refs/temrax/merge-locks/main';

export async function requireTarget(
  directory: string,
  { base, head }: RevisionPair,
): Promise<void> {
  if ((await refValue(directory, main)) !== base) throw new AdapterRefusal('stale_base');
  const ancestry = await git(directory, ['merge-base', '--is-ancestor', base, head]);
  if (ancestry.code === 1) throw new AdapterRefusal('non_fast_forward');
  checked(ancestry);
}

export async function headTree(directory: string, head: string): Promise<string> {
  const [commit, tree] = checked(
    await git(directory, ['rev-parse', '--revs-only', head + '^{commit}', head + '^{tree}']),
  )
    .trim()
    .split('\n');
  // An annotated tag peels to a commit too, but cannot itself be a parent.
  if (commit !== head || !isObjectId(tree)) throw new AdapterRefusal('invalid_record');
  return tree;
}

// The blob ID is the token. "create" is compare-and-set from absent, irrespective of age.
async function acquire(directory: string, id: number): Promise<string> {
  const body = `pull ${id}\nnonce ${randomBytes(32).toString('hex')}\n`;
  const token = checked(await git(directory, ['hash-object', '-w', '--stdin'], body)).trim();
  const result = await git(
    directory,
    ['update-ref', '--no-deref', '--stdin'],
    `create ${mergeLock} ${token}\n`,
  );
  if (result.code !== 0 && (await refValue(directory, mergeLock)) !== undefined)
    throw new AdapterRefusal('lock_held');
  checked(result);
  return token;
}

async function release(directory: string, token: string): Promise<void> {
  const result = await git(directory, ['update-ref', '--no-deref', '-d', mergeLock, token]);
  // A failed comparison means this holder has nothing left to release.
  if (result.code !== 0 && (await refValue(directory, mergeLock)) === token) checked(result);
}

// With the target already an ancestor, even a two-parent merge has exactly the head tree.
// Fixed commit bytes keep the candidate independent of the local identity, time and lock token.
async function mergeCommit(directory: string, { base, head }: RevisionPair, tree: string) {
  const identity = 'Temrax gate <gate@temrax.invalid> 946684800 +0000';
  const body = [
    `tree ${tree}`,
    `parent ${base}`,
    `parent ${head}`,
    `author ${identity}`,
    `committer ${identity}`,
    '',
    'Merge delivery',
    '',
  ].join('\n');
  return checked(
    await git(directory, ['hash-object', '-t', 'commit', '-w', '--stdin'], body),
  ).trim();
}

type Snapshot = Awaited<ReturnType<typeof boundSnapshot>>;

async function publish(
  directory: string,
  token: string,
  { ref, stored, record }: Snapshot,
  candidate: MergeCandidate,
): Promise<MergeResult> {
  const pull = { ...record, state: 'merged' } as const;
  const next = await writeTree(directory, pull);
  const changes = [
    `delete ${mergeLock} ${token}`,
    `update ${main} ${candidate.commit} ${candidate.base}`,
    `update ${ref} ${next} ${stored}`,
  ];
  const result = await git(
    directory,
    ['update-ref', '--no-deref', '--stdin'],
    changes.join('\n') + '\n',
  );
  if (result.code !== 0) {
    // Diagnose only. In particular, another writer's identical result is never our success.
    if ((await refValue(directory, mergeLock)) !== token) throw new AdapterRefusal('lock_lost');
    if ((await refValue(directory, main)) !== candidate.base)
      throw new AdapterRefusal('stale_base');
    if ((await boundSnapshot(directory, candidate)).stored !== stored)
      throw new AdapterRefusal('concurrent_edit');
    checked(result);
  }
  return { outcome: 'merged', pull };
}

export function serializeMerges(directory: string): WithMergeLock {
  return async ({ id, base, head }, strategy, run) => {
    pullRef(id);
    if (
      !isObjectId(base) ||
      !isObjectId(head) ||
      (strategy === 'merge-commit' && base === head) ||
      (strategy !== 'fast-forward' && strategy !== 'merge-commit')
    )
      throw new AdapterRefusal('invalid_input');
    const token = await acquire(directory, id);
    let active = true;
    let published = false;
    try {
      const request = await boundSnapshot(directory, { id, base, head });
      if (request.record.state !== 'ready') throw new AdapterRefusal('wrong_state');
      await requireTarget(directory, request.record);
      const tree = await headTree(directory, head);
      const commit =
        strategy === 'fast-forward' ? head : await mergeCommit(directory, request.record, tree);
      const candidate = Object.freeze({ id, base, head, tree, commit });
      return await run({
        candidate,
        async publish(decision) {
          if (!active) throw new AdapterRefusal('lock_lost');
          active = false;
          if (decision.id !== id) throw new AdapterRefusal('invalid_input');
          if (decision.base !== base) throw new AdapterRefusal('base_mismatch');
          if (decision.head !== head) throw new AdapterRefusal('head_mismatch');
          if (decision.tree !== tree) throw new AdapterRefusal('tree_mismatch');
          const result = await publish(directory, token, request, candidate);
          published = true;
          return result;
        },
      });
    } finally {
      active = false;
      if (!published) await release(directory, token);
    }
  };
}
