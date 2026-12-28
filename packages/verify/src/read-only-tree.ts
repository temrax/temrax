// The read-only work tree P plans from (stage 1b, row M7.6a): Q's files as the stack adapter reads
// them, written by this module itself from Git's objects, byte for byte. P is trusted and Q is
// candidate content, so nothing of Q may run or redirect a read: Git runs in verification's own
// environment (no hooks, no user or system configuration, no replace objects, no transport), every
// blob is written as its bytes (no filter, smudge, attribute, line-end conversion or LFS applies:
// none of them is a Git checkout), and a tree that holds anything but regular files refuses: a
// symbolic link could point out of the tree, a gitlink names another repository. No install, no
// package script and no submodule update ever runs, and nothing outside the tracked files exists,
// so no module resolves out of Q's `node_modules`.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  blobContents,
  checkSubmodules,
  gitText,
  objectIdPattern,
  type GitRepository,
} from './git.ts';
import { VerifyRefusal } from './refusal.ts';

/** A path segment that would leave the folder or name it differently on another file system. */
const unsafeSegment = /^(?:\.|\.\.|\.git)$|[\\:*?"<>|]|[. ]$/iu;

/**
 * Writes the regular files of `commit`'s tree below `folder` and answers how many it wrote. The
 * folder must not exist yet or be empty, so the stack adapter reads Q's files alone: anything else
 * refuses with `folder_not_empty`. A symbolic link, a gitlink or a path that could leave the folder
 * refuses with `tree_entry_refused`. Only the queue planner supplies a base to check and
 * populate unchanged gitlinks from initialized stores. It receives any module refusal by name.
 */
export async function writeReadOnlyTree(
  target: GitRepository,
  commit: string,
  folder: string,
  moduleBase?: string,
) {
  if (!objectIdPattern.test(commit)) throw new VerifyRefusal('unresolvable_source');
  let present: string[] = [];
  try {
    present = await readdir(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR') throw new VerifyRefusal('folder_not_empty');
    if (code !== 'ENOENT') throw error;
  }
  if (present.length > 0) throw new VerifyRefusal('folder_not_empty');
  const listing = await gitText(target, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  const files: { readonly path: string; readonly blob: string; readonly mode: string }[] = [];
  for (const entry of listing.split('\0')) {
    if (entry.length === 0) continue;
    const match = /^([0-7]{6}) ([a-z]+) ([0-9a-f]+)\t(.+)$/su.exec(entry);
    if (match === null) throw new VerifyRefusal('git_failed');
    const [, mode, type, blob, path] = match;
    if (mode === '160000' && type === 'commit' && moduleBase) continue;
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755'))
      throw new VerifyRefusal('tree_entry_refused');
    if (path!.split('/').some((segment) => segment.length === 0 || unsafeSegment.test(segment)))
      throw new VerifyRefusal('tree_entry_refused');
    files.push({ path: path!, blob: blob!, mode: mode! });
  }
  if (moduleBase) {
    const { issue } = await checkSubmodules(target, commit, moduleBase, {
      output: folder,
      readOnly: true,
    });
    if (issue) return issue;
  }
  const contents = await blobContents(target, [...new Set(files.map((file) => file.blob))]);
  for (const file of files) {
    const bytes = contents.get(file.blob);
    if (bytes === undefined) throw new VerifyRefusal('git_failed');
    const place = join(folder, ...file.path.split('/'));
    await mkdir(dirname(place), { recursive: true });
    // `wx`: never over an existing file, so no earlier entry or link is written through.
    await writeFile(place, bytes, { flag: 'wx', mode: file.mode === '100755' ? 0o755 : 0o644 });
  }
  return files.length;
}
