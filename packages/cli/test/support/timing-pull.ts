import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { git } from './observed.ts';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
export function store(
  repository: string,
  ref: string,
  records: readonly string[],
  at = '2030-01-02T00:00:00Z',
  /** The store as it was, when these records come on top of it. */
  before?: string,
) {
  const write = (args: string[], input: string) =>
    execFileSync(testGit, args, { cwd: repository, input, encoding: 'utf8' }).trim();
  const entries = records.map(
    (text) =>
      '100644 blob ' + write(['hash-object', '-w', '--stdin'], text) + '\t' + sha(text) + '\n',
  );
  const tree = write(['mktree'], entries.join(''));
  const parent = before === undefined ? [] : ['-p', before];
  const commit = git(repository, at, 'commit-tree', tree, ...parent, '-m', 'toy record');
  git(repository, null, 'update-ref', 'refs/temrax/' + ref, commit);
  return commit;
}

// The VCS adapter reads a narrower, independent GraphQL answer for the same pull.
export function mergedPull(headRefOid: string, base: string) {
  return {
    data: {
      repository: {
        defaultBranchRef: { name: 'main' },
        mergeQueue: null,
        pullRequest: {
          id: 'PR_example',
          number: 11,
          state: 'MERGED',
          isDraft: false,
          headRefOid,
          baseRefName: 'main',
          baseRefOid: base,
          baseRef: null,
          mergeCommit: { oid: headRefOid, parents: { nodes: [{ oid: base }] } },
          mergeQueueEntry: null,
        },
      },
    },
  };
}
