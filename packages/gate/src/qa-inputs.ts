import { directImports } from '@temrax/core/project-files';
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
    for (const files of await sides) {
      for (const path of judged) {
        const text = files.get(path);
        if (text && directImports(path, text, entries, files).size) return true;
      }
    }
    return false;
  };
}
