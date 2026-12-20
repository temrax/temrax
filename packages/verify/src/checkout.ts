// Compare only files whose bytes differ from the blob. Git, in a private repository,
// applies its own checkout rules (including text=auto and mixed/binary detection).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { disposableFolder } from '@temrax/supervisor/host';
import type { GitRepository, TreeEntry } from './git.ts';
import { VerifyRefusal } from './refusal.ts';

export type TreeDifference = 'dirty_tree' | 'dirty_tree_line_endings' | null;

type Plumbing = (
  repository: GitRepository,
  args: readonly string[],
  input?: Buffer,
) => Promise<string>;

function objectName(bytes: Buffer, length: number) {
  return createHash(length === 64 ? 'sha256' : 'sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
}

// This comparison is for the refusal reason only. In particular, a mixture of LF and
// CRLF that normalizes to the same text is never itself evidence of a clean tree.
function sameLines(a: Buffer, b: Buffer) {
  let i = 0,
    j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === 13 && a[i + 1] === 10) i++;
    if (b[j] === 13 && b[j + 1] === 10) j++;
    if (a[i++] !== b[j++]) return false;
  }
  return i === a.length && j === b.length;
}

// No init template, user attributes, repository configuration or drivers. In the empty
// worktree Git takes .gitattributes from the commit's private index. Mask unrelated
// transformations even if committed attributes request them.
async function prepare(root: string, objects: string, commit: string) {
  const dir = join(root, '.git');
  await mkdir(join(dir, 'objects', 'info'), { recursive: true });
  await mkdir(join(dir, 'refs'));
  await mkdir(join(dir, 'info'));
  await writeFile(join(dir, 'HEAD'), 'ref: refs/heads/none\n');
  await writeFile(
    join(dir, 'config'),
    commit.length === 64
      ? '[core]\n repositoryformatversion = 1\n[extensions]\n objectformat = sha256\n'
      : '[core]\n repositoryformatversion = 0\n',
  );
  await writeFile(join(dir, 'objects', 'info', 'alternates'), objects + '\n');
  await writeFile(
    join(dir, 'info', 'attributes'),
    '* !filter !ident !working-tree-encoding !crlf\n',
  );
}

export async function checkoutDifference(
  target: GitRepository,
  commit: string,
  objects: string,
  files: readonly TreeEntry[],
  blobs: ReadonlyMap<string, Buffer>,
  git: Plumbing,
): Promise<TreeDifference> {
  const root = disposableFolder('temrax-verify-index');
  try {
    await prepare(root, objects, commit);
    const scratch = { git: target.git, repository: root };
    await git(scratch, ['read-tree', commit]);
    // --temp materializes only random names directly in the private repository. No
    // tracked path is written to disk, including attribute files, symlinks or hooks.
    const listing = await git(
      scratch,
      ['checkout-index', '--temp', '-z', '--stdin'],
      Buffer.from(files.map((file) => file.path + '\0').join('')),
    );
    const names = listing.split('\0');
    if (names.pop() !== '' || names.length !== files.length) throw new VerifyRefusal('git_failed');
    let difference: TreeDifference = null;
    for (const [index, file] of files.entries()) {
      const name = names[index]!;
      const tab = name.indexOf('\t');
      const temp = name.slice(0, tab);
      if (!/^\.merge_file_[a-zA-Z0-9]+$/u.test(temp) || name.slice(tab + 1) !== file.path)
        throw new VerifyRefusal('git_failed');
      const blob = blobs.get(file.object)!;
      // The object store is not trusted to return bytes matching the requested ID.
      if (objectName(blob, file.object.length) !== file.object) return 'dirty_tree';
      const bytes = await readFile(join(target.repository, file.path));
      if (!sameLines(blob, bytes)) return 'dirty_tree';
      const expected = await readFile(join(root, temp));
      if (!expected.equals(bytes)) difference = 'dirty_tree_line_endings';
    }
    return difference;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
