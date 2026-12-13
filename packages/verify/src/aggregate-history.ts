// A window includes the changes of every first-parent transition, even reverted paths.
import { parseVerifyRecord, type AggregateAssignment } from '@temrax/schema/verify';
import { sha256 } from './canonical.ts';
import {
  blobBytes,
  changedPaths,
  decodeText,
  fileBlob,
  gitText,
  objectIdPattern,
  resolveCommit,
  type GitRepository,
} from './git.ts';

export const assignmentPath = '.github/temrax/aggregate-assignment.json';

export interface Publication {
  readonly assignment: AggregateAssignment;
  readonly digest: string;
  readonly commit: string;
  readonly parent: string;
}

export interface AggregateHistory {
  publication(tip: string): Promise<Publication | null>;
  commits(start: string, tip: string): Promise<readonly string[] | null>;
  paths(start: string, commits: readonly string[]): Promise<readonly string[]>;
}

export function aggregateHistory(repository: GitRepository): AggregateHistory {
  return {
    async publication(tip) {
      const blob = await fileBlob(repository, tip, assignmentPath);
      if (!blob) {
        const entry = await gitText(repository, ['ls-tree', '-z', tip, '--', assignmentPath]);
        if (entry) throw new Error('The assignment must be a regular file');
        return null;
      }
      const bytes = await blobBytes(repository, blob);
      const assignment = parseVerifyRecord(decodeText(bytes), 'aggregate-assignment');
      // An older publication of identical bytes cannot authorize a later restoration.
      const commit = (
        await gitText(repository, [
          'rev-list',
          '--first-parent',
          '--max-count=1',
          tip,
          '--',
          assignmentPath,
        ])
      ).trim();
      if (
        !objectIdPattern.test(commit) ||
        (await fileBlob(repository, commit, assignmentPath)) !== blob
      )
        throw new Error('No publishing commit');
      const parent = await resolveCommit(repository, commit + '^1');
      if (!parent) throw new Error('Missing publication base');
      return { assignment, commit, parent, digest: sha256(bytes) };
    },
    async commits(start, tip) {
      if ((await resolveCommit(repository, start)) !== start) return null;
      const listing = await gitText(repository, [
        'rev-list',
        '--first-parent',
        '--parents',
        '--reverse',
        start + '..' + tip,
      ]);
      let previous = start;
      const commits = [];
      for (const row of listing.split('\n').filter(Boolean)) {
        const [commit, parent] = row.split(' ');
        if (!commit || !objectIdPattern.test(commit) || previous !== parent) return null;
        commits.push(commit);
        previous = commit;
      }
      return previous === tip ? commits : null;
    },
    async paths(start, commits) {
      const paths = new Set<string>();
      let previous = start;
      for (const commit of commits) {
        for (const path of await changedPaths(repository, previous, commit)) paths.add(path);
        previous = commit;
      }
      return [...paths].sort();
    },
  };
}
