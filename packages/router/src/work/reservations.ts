import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { THREAD } from '../launchers/evidence.ts';
import { RouterRefusal } from '../refusal.ts';

export function folderId(folder: string): string {
  const entry = statSync(folder, { bigint: true, throwIfNoEntry: false });
  if (!entry?.isDirectory() || !entry.ino)
    throw new RouterRefusal('worktree_invalid', 'no worktree directory');
  return entry.dev + '-' + entry.ino;
}

// The slot is held through the Git step. Its owner lives under the same tree
// lock after a recovery handoff. No lookup by a caller-supplied project name.
export function reserveSlot(
  root: string,
  owner: string,
  job: string,
  project: string,
  limit: number,
) {
  const slots = join(root, 'projects', project);
  mkdirSync(slots, { recursive: true, mode: 0o700 });
  for (let index = 0; index < limit; index++) {
    const slot = join(slots, String(index));
    try {
      mkdirSync(slot, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    try {
      mkdirSync(join(slot, job));
      try {
        mkdirSync(join(owner, project + '_' + index));
      } catch (error) {
        rmdirSync(join(slot, job));
        throw error;
      }
    } catch (error) {
      rmdirSync(slot);
      throw error;
    }
    // A lower bound on a newer base also counts higher slots still occupied.
    if (readdirSync(slots).length > limit) break;
    return;
  }
  throw new RouterRefusal('work_limit', 'the project has no free work slot');
}

export function freeSlot(root: string, owner: string, job: string) {
  const entries = readdirSync(owner);
  if (!entries.length) return;
  const match = /^([0-9]+-[0-9]+)_([0-9]+)$/u.exec(entries[0]!);
  if (!match || entries.length !== 1) throw new Error('invalid work slot reference');
  const slot = join(root, 'projects', match[1]!, match[2]!);
  rmdirSync(join(slot, job));
  rmdirSync(slot);
  rmdirSync(join(owner, entries[0]!));
}

// A conversation belongs to its originating job forever. A caller can name the
// conversation but only the job's private files supply the comparison value.
export function conversationBinding(root: string, context: readonly string[]) {
  const index = join(root, 'conversations');
  function marker(path: string) {
    const info = lstatSync(path);
    return info.isFile() && info.size === 0;
  }
  const proof = (id: string, job: string) => {
    const digest = createHash('sha256')
      .update(JSON.stringify([id, ...context]))
      .digest('hex');
    return join(root, 'jobs', job, 'conversation-' + digest);
  };
  return {
    check(id: string) {
      try {
        const entries = readdirSync(join(index, id));
        const job = entries[0];
        if (
          entries.length === 1 &&
          job &&
          THREAD.test(job) &&
          marker(join(index, id, job)) &&
          marker(proof(id, job))
        )
          return;
      } catch {
        // Missing or incomplete records give no authority.
      }
      throw new RouterRefusal('continuation_invalid', 'the prior work job does not match');
    },
    remember(id: string, job: string) {
      mkdirSync(index, { recursive: true, mode: 0o700 });
      mkdirSync(join(index, id), { mode: 0o700 });
      writeFileSync(proof(id, job), '', { flag: 'wx', mode: 0o600 });
      writeFileSync(join(index, id, job), '', { flag: 'wx', mode: 0o600 });
    },
  };
}
