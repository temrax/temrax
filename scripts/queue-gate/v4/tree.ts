// A file of a commit as Git's tree listing names it: only a regular file counts.

/**
 * The object of a path in the answer of `git ls-tree -z <commit> -- <path>`: a regular file (mode
 * 100644, a blob) at exactly that path, else null.
 */
export function regularFileOf(answer: string, path: string): string | null {
  const entries = answer.split('\0').filter((entry) => entry !== '');
  if (entries.length !== 1) return null;
  const match = /^100644 blob ([0-9a-f]{40})\t(.*)$/su.exec(entries[0]!);
  return match !== null && match[2] === path ? match[1]! : null;
}
