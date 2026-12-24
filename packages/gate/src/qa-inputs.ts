import { resolveDirectImports } from '@temrax/core/project-files';
import type { PathScope } from '@temrax/schema/verify';
import { blobContents, changedPaths, trackedEntries, type GitRepository } from '@temrax/verify';
import { coveredPaths } from './required.ts';

interface SideSources {
  readonly tree: ReadonlySet<string>;
  readonly files: ReadonlyMap<string, string>;
}

async function sources(
  git: GitRepository,
  commit: string,
  judged: ReadonlySet<string>,
): Promise<SideSources> {
  const tracked = await trackedEntries(git, commit);
  const tree = new Set(tracked.map(({ path }) => path));
  const files = tracked.filter(
    ({ path, mode }) =>
      (mode === '100644' || mode === '100755') &&
      (judged.has(path) || /^packages\/[^/]+\/package\.json$/u.test(path)),
  );
  const blobs = await blobContents(
    git,
    files.map((file) => file.object),
  );
  return {
    tree,
    files: new Map(files.map(({ path, object }) => [path, blobs.get(object)!.toString('utf8')])),
  };
}

/** QA may predate the first edit. Take the subject from the pull request now. */
export async function qaInputs(git: GitRepository, base: string, head: string, paths: PathScope) {
  const judged = new Set(coveredPaths(paths, await changedPaths(git, base, head)));
  let sides: Promise<SideSources[]> | undefined;
  return async (moved: readonly string[]) => {
    if (!judged.size || !moved.length) return false;
    if (coveredPaths([...judged], moved).length) return true;
    const planMoved = coveredPaths(paths, moved).length > 0;
    // Resolve against the upstream delta so that deleted targets still count.
    const entries = new Set(moved);
    sides ??= Promise.allSettled([sources(git, base, judged), sources(git, head, judged)]).then(
      (settled) => {
        const list: SideSources[] = [];
        for (const item of settled) {
          if (item.status === 'rejected') throw item.reason;
          list.push(item.value);
        }
        return list;
      },
    );
    const resolvedSides = await sides;
    for (const path of judged) {
      let readable = false;
      for (const { tree, files } of resolvedSides) {
        const text = files.get(path);
        if (text === undefined) continue;
        readable = true;
        const resolved = resolveDirectImports(path, text, entries, files, {
          foldCase: true,
          tree,
        });
        if (resolved.paths.size) return true;
        // Where the imports of a judged file cannot all be read, fall back to the old rule.
        if (!resolved.complete && planMoved) return true;
      }
      if (!readable && planMoved) return true;
    }
    return false;
  };
}
