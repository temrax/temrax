// Keep Git identity separate from the released view. In particular, neither a withheld blob's
// object ID nor a new field enters the manifest, checkout or prompt.
import { createHash } from 'node:crypto';
import { directImports } from '@temrax/core/project-files';
import type { ReviewView, Side } from './view.ts';

interface Entry {
  readonly state: string;
  readonly text: string | null;
  readonly id: string;
  readonly mode: string;
}
type Index = ReadonlyMap<string, string>;
const retained = new WeakMap<
  ReviewView,
  Record<Side, { entries: Index; manifests: ReadonlyMap<string, string> }>
>();

export function retainEntries(view: ReviewView, sides: Record<Side, ReadonlyMap<string, Entry>>) {
  const index = (entries: ReadonlyMap<string, Entry>) => {
    const result = new Map<string, string>();
    for (const [path, entry] of entries)
      result.set(
        path,
        createHash('sha256')
          .update(JSON.stringify([path, entry.mode, entry.id]))
          .digest('hex'),
      );
    // Keep only released manifests. Incidental context selection can vary when
    // another path changes, but module resolution must stay the same.
    const manifests = new Map<string, string>();
    for (const [path, entry] of entries)
      if (
        entry.state === 'released' &&
        entry.text !== null &&
        /^packages\/[^/]+\/package\.json$/u.test(path)
      )
        manifests.set(path, entry.text);
    return { entries: result, manifests };
  };
  retained.set(view, { base: index(sides.base), candidate: index(sides.candidate) });
}

/** Fingerprint the judged files and their direct context on both sides of the change.
 * A disjoint base refresh shows the branch before integration. Its untouched files
 * come from the base at merge time, including imports changed only by that refresh. */
export function viewUnits(
  view: ReviewView,
  judged: readonly string[],
  authored: readonly string[],
) {
  const found = retained.get(view);
  if (!found) throw new Error('Unknown review view');
  const sides = found;
  const changes = new Set(authored);
  const selected = new Set(judged);
  const imports = new Set<string>();
  for (const side of ['base', 'candidate'] as const) {
    const files = new Map(view.files[side].map((file) => [file.path, file.text]));
    for (const path of selected) {
      const text = files.get(path);
      if (text === undefined) continue;
      for (const dependency of directImports(
        path,
        text,
        sides[side].entries,
        sides[side].manifests,
      ))
        if (!selected.has(dependency)) imports.add(dependency);
    }
  }
  function units(paths: Set<string>) {
    return [...paths]
      .sort()
      .map((path) => {
        const base = sides.base.entries.get(path) ?? null;
        const candidate = changes.has(path) ? (sides.candidate.entries.get(path) ?? null) : base;
        return { path, base, candidate };
      })
      .filter((unit) => unit.base !== null || unit.candidate !== null);
  }
  return { judged: units(selected), imports: units(imports) };
}
