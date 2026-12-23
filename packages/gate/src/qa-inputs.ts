import { resolveDirectImports } from '@temrax/core/project-files';
import type { PathScope } from '@temrax/schema/verify';
import { blobContents, changedPaths, trackedEntries, type GitRepository } from '@temrax/verify';
import { coveredPaths } from './required.ts';

async function sources(git: GitRepository, commit: string, judged: ReadonlySet<string>) {
  const files = (await trackedEntries(git, commit)).filter(
    ({ path, mode }) =>
      (mode === '100644' || mode === '100755') &&
      (judged.has(path) || /^packages\/[^/]+\/package\.json$/u.test(path)),
  );
  const blobs = await blobContents(
    git,
    files.map((file) => file.object),
  );
  return new Map(files.map(({ path, object }) => [path, blobs.get(object)!.toString('utf8')]));
}

/** QA may predate the first edit. Take the subject from the pull request now. */
export async function qaInputs(git: GitRepository, base: string, head: string, paths: PathScope) {
  const judged = new Set(coveredPaths(paths, await changedPaths(git, base, head)));
  let sides: Promise<Map<string, string>[]> | undefined;
  return async (moved: readonly string[]) => {
    if (!judged.size || !moved.length) return false;
    if (coveredPaths([...judged], moved).length) return true;
    const planMoved = coveredPaths(paths, moved).length > 0;
    // Resolve against the upstream delta so that deleted targets still count.
    const entries = new Set(moved);
    sides ??= Promise.allSettled([sources(git, base, judged), sources(git, head, judged)]).then(
      (settled) => {
        const maps: Map<string, string>[] = [];
        for (const item of settled) {
          if (item.status === 'rejected') throw item.reason;
          maps.push(item.value);
        }
        return maps;
      },
    );
    const resolvedSides = await sides;
    for (const path of judged) {
      let readable = false;
      for (const files of resolvedSides) {
        const text = files.get(path);
        if (text === undefined) continue;
        readable = true;
        const resolved = resolveDirectImports(path, text, entries, files, { foldCase: true });
        if (resolved.paths.size) return true;
        // Where the imports of a judged file cannot all be read, fall back to the old rule.
        if (!resolved.complete && planMoved) return true;
      }
      if (!readable && planMoved) return true;
    }
    return false;
  };
}
