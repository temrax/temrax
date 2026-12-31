// The image of a surface (REQ-PROD-016, REQ-GATE-004): SHA-256 of the canonical JSON text of the
// `[path, mode, object]` list of every entry of a commit's tree that is not a folder (files, links
// and gitlinks) and that a baseline prefix covers, sorted by path in UTF-16 code units. Compare folded
// paths for coverage and hash the original tree spelling. See `docs/design/gate.md`.
import type { Surface } from '@temrax/schema/verify';
import {
  canonicalJson,
  enforcingCovers,
  sha256,
  trackedEntries,
  type GitRepository,
  type TrackedEntry,
} from '@temrax/verify';
import type { SurfaceImage } from './types.ts';

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The image of `baseline` among the entries of one tree. */
export function imageOf(entries: readonly TrackedEntry[], baseline: readonly string[]): string {
  const covered = entries
    .filter(
      (entry) =>
        entry.mode !== '040000' && baseline.some((prefix) => enforcingCovers(prefix, entry.path)),
    )
    .map((entry) => [entry.path, entry.mode, entry.object])
    .sort((left, right) => byString(left[0]!, right[0]!));
  return sha256(canonicalJson(covered));
}

/** The images of `surfaces` at `commit`, sorted by ID, from one listing of its tree. */
export async function surfaceImages(
  git: GitRepository,
  commit: string,
  surfaces: readonly Pick<Surface, 'id' | 'baseline'>[],
): Promise<SurfaceImage[]> {
  if (surfaces.length === 0) return [];
  const entries = await trackedEntries(git, commit);
  return surfaces
    .map((surface) => ({ id: surface.id, image: imageOf(entries, surface.baseline) }))
    .sort((left, right) => byString(left.id, right.id));
}
