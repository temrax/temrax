import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkRestrictedAccess, nativePathFileSystem, removeEntry } from '@temrax/core';
import type { AccessPolicy, AccessReason, PathFileSystem } from '@temrax/core';
import type { WorkspaceGuard } from './dispatch.ts';

// The files a writing job may change and where its saved states go. Every target must pass the
// restricted-writer rule of `@temrax/core` (Markdown in a configured directory, links resolved, no
// key file, no Git metadata). `stateDirectory` must not exist yet; its parent must.
export interface QaWrite {
  readonly targets: readonly string[];
  readonly policy: AccessPolicy;
  readonly stateDirectory: string;
}

export type QaRefusal = { readonly target: string; readonly reason: AccessReason };

// Checks every target with the shared rule; the first refused target is reported.
export async function checkQaTargets(
  write: QaWrite,
  filesystem: PathFileSystem = nativePathFileSystem,
): Promise<QaRefusal | null> {
  if (!Array.isArray(write.targets) || write.targets.length === 0)
    return { target: '', reason: 'invalid_request' };
  if (new Set(write.targets).size !== write.targets.length)
    return { target: '', reason: 'invalid_request' };
  for (const target of write.targets) {
    const decision = await checkRestrictedAccess(
      { operation: 'write', path: target },
      write.policy,
      filesystem,
    );
    if (!decision.allowed) return { target, reason: decision.reason };
  }
  return null;
}

type Snapshot = readonly (Buffer | null)[];

function readTarget(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const sameBytes = (a: Buffer | null, b: Buffer | null) =>
  a === null ? b === null : b !== null && a.equals(b);

// One state of every target in <stateDirectory>/<name>: the files by index and `manifest.json`
// with each target's path and SHA-256 (null when absent), written under a temporary name and then
// renamed, so a state is never half published.
function writeState(directory: string, name: string, targets: readonly string[], state: Snapshot) {
  const temporary = join(directory, `.${name}.tmp`);
  removeEntry(temporary, { recursive: true });
  mkdirSync(temporary);
  const files = targets.map((target, index) => {
    const bytes = state[index] ?? null;
    if (bytes !== null) writeFileSync(join(temporary, String(index)), bytes);
    return {
      path: target,
      sha256: bytes === null ? null : createHash('sha256').update(bytes).digest('hex'),
    };
  });
  writeFileSync(join(temporary, 'manifest.json'), `${JSON.stringify({ files }, null, 2)}\n`);
  renameSync(temporary, join(directory, name));
}

export interface FileWorkspaceGuard extends WorkspaceGuard {
  // Copies the targets' current bytes to <stateDirectory>/halt; the workspace keeps them.
  keepPartial(): void;
  // Whether any target differs from the saved initial state.
  changed(): boolean;
}

// The workspace guard of a writing job over files. `save` keeps the initial state in memory and in
// <stateDirectory>/before before the first attempt. `restore` checks every target again with the
// shared rule and writes back each changed one on its own: a target the job replaced by a link, or
// moved out of the allowed directories, is never written through, and the restore fails.
export function fileWorkspaceGuard(
  write: QaWrite,
  filesystem: PathFileSystem = nativePathFileSystem,
): FileWorkspaceGuard {
  const targets = [...write.targets];
  let saved: Snapshot | null = null;
  const current = (): Snapshot => targets.map(readTarget);
  return {
    save() {
      const state = current();
      mkdirSync(write.stateDirectory);
      writeState(write.stateDirectory, 'before', targets, state);
      saved = state;
    },
    async restore() {
      if (saved === null) throw new Error('nothing saved');
      const initial = saved;
      const failed: string[] = [];
      for (const [index, target] of targets.entries()) {
        try {
          const original = initial[index] ?? null;
          // Every target is checked, also an unchanged one: the next attempt writes to it, and a
          // link to an outside file with the same bytes must not survive the restore.
          const decision = await checkRestrictedAccess(
            { operation: 'write', path: target },
            write.policy,
            filesystem,
          );
          if (!decision.allowed) throw new Error(decision.reason);
          if (sameBytes(readTarget(target), original)) continue;
          if (original === null) rmSync(target, { force: true });
          else writeFileSync(target, original);
        } catch {
          failed.push(target);
        }
      }
      if (failed.length > 0) throw new Error(`restore failed for ${failed.length} target(s)`);
    },
    keepPartial() {
      writeState(write.stateDirectory, 'halt', targets, current());
    },
    changed() {
      if (saved === null) return false;
      const initial = saved;
      // A target that can no longer be read as a file (the job made it a directory, say) changed.
      return targets.some((target, index) => {
        try {
          return !sameBytes(readTarget(target), initial[index] ?? null);
        } catch {
          return true;
        }
      });
    },
  };
}
