// G checks the published stores against the immediately preceding group. No earlier
// plans, dispatches or test results participate in the current verification.
import { createHash } from 'node:crypto';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseRecordTips, GovernanceRecordRefusal } from '@temrax/schema/governance';
import { parseVerifyRecord, type RecordTip } from '@temrax/schema/verify';
import { gitText, isAncestor, type GitRepository } from './git.ts';

/** Read the one snapshot in the queue artifact, reporting whether it used the legacy index format. */
export function readStoreTipsWithFormat(
  manifestText: string,
  files: ReadonlyMap<string, Uint8Array>,
): { readonly tips: readonly RecordTip[]; readonly legacy: boolean } {
  const manifest = parseCiRecord(manifestText, 'ci-history-run');
  if (files.size !== manifest.records.length) throw new Error('Unbound record files');
  for (const name of manifest.records) {
    const bytes = files.get(name);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== name)
      throw new Error('Unbound record file');
  }
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    files.get(manifest.index)!,
  );
  let snapshot;
  try {
    snapshot = parseRecordTips(text);
  } catch (error) {
    if (!(error instanceof GovernanceRecordRefusal)) throw error;
    // At the pin transition the preceding run can still have a version-one history index.
    const legacy = parseVerifyRecord(text, 'history-index');
    if (legacy.repository !== manifest.repository) throw new Error('Foreign record tips');
    return { tips: legacy.recordTips, legacy: true };
  }
  if (snapshot.repository !== manifest.repository || files.size !== 1)
    throw new Error('Unbound record tips');
  return { tips: snapshot.tips, legacy: false };
}

/** Read the one snapshot in the queue artifact after the workflow and run have been checked. */
export function readStoreTips(
  manifestText: string,
  files: ReadonlyMap<string, Uint8Array>,
): readonly RecordTip[] {
  return readStoreTipsWithFormat(manifestText, files).tips;
}

/** Why the published stores did not only grow since the previous group read them. */
export type StoreTips =
  | { readonly outcome: 'grown' }
  | {
      readonly outcome: 'rewritten';
      readonly ref: string;
      readonly reason: 'tip_removed' | 'not_descendant' | 'entry_dropped';
    };

/**
 * Whether every store tip the previous group recorded is still there now and only grew: the current tip
 * descends from the recorded one, and every file of the recorded tip's tree is in the current
 * tip's tree with the same object. A ref the previous group did not record is new and checks nothing.
 * Both tips' objects must be in `git`.
 */
export async function checkStoreTips(
  git: GitRepository,
  recorded: readonly RecordTip[],
  current: readonly RecordTip[],
): Promise<StoreTips> {
  for (const before of recorded) {
    if (before.commit === null) continue;
    const now = current.find((tip) => tip.ref === before.ref)?.commit ?? null;
    if (now === null) return { outcome: 'rewritten', ref: before.ref, reason: 'tip_removed' };
    let descends = false;
    try {
      descends = await isAncestor(git, before.commit, now);
    } catch {
      descends = false;
    }
    if (!descends) return { outcome: 'rewritten', ref: before.ref, reason: 'not_descendant' };
    const kept = await files(git, now);
    if (before.commit !== now) {
      for (const [path, object] of await files(git, before.commit))
        if (kept.get(path) !== object)
          return { outcome: 'rewritten', ref: before.ref, reason: 'entry_dropped' };
    }
  }
  return { outcome: 'grown' };
}

/** The files of a commit's tree, by path, with their objects. */
async function files(git: GitRepository, commit: string): Promise<Map<string, string>> {
  const listing = await gitText(git, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const found = new Map<string, string>();
  for (const line of listing.split('\0')) {
    if (line.length === 0) continue;
    const match = /^\d{6} [a-z]+ ([0-9a-f]+)\t(.+)$/su.exec(line);
    if (match === null) throw new Error('Unreadable tree entry');
    found.set(match[2]!, match[1]!);
  }
  return found;
}
