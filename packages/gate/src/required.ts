// The required set (REQ-GATE-016): derived only from the contract head, the base configuration and
// the diff. Received verdicts, results and acceptances never reach this function, so they can
// neither add to the set nor remove from it. `docs/design/gate.md` is the note.
import { isDeepStrictEqual } from 'node:util';
import { fromVersion8, reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import type { ContractHead, PathScope } from '@temrax/schema/verify';
import { enforcingCovers } from '@temrax/verify';
import type { RequiredAssignment, RequiredSet } from './types.ts';

export interface RequiredInput {
  /** The delivery's contract head; only an authorized version-2 head contributes. */
  readonly contract: ContractHead | null;
  /** The effective configuration of the base, resolved without a per-run override. */
  readonly config: EffectiveConfig;
  /** Sorted paths the merge changes on the base. */
  readonly changed: readonly string[];
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = (values: readonly string[]) => [...new Set(values)].sort(byString);

/** The paths of `changed` that `scope` covers, in the order of `changed`. */
export function coveredPaths(scope: PathScope, changed: readonly string[]): string[] {
  if (scope === 'repository') return [...changed];
  return changed.filter((path) => scope.some((prefix) => enforcingCovers(prefix, path)));
}

/** An import can protect a different role from the one judging its caller. */
export function protectedImport(config: EffectiveConfig, path: string): boolean {
  return reviewSettings(config).required.some(
    ({ paths }) =>
      paths === 'repository' ||
      paths.some(
        (prefix) =>
          enforcingCovers(prefix, path) ||
          // A withheld folder represents all of its children with one tree ID.
          (path.endsWith('/') && enforcingCovers(path, prefix)),
      ),
  );
}

export function sameRequiredPaths(before: EffectiveConfig, now: EffectiveConfig): boolean {
  const qa = (config: EffectiveConfig) => (fromVersion8(config) ? (config.qa?.required ?? []) : []);
  return (
    isDeepStrictEqual(reviewSettings(before).required, reviewSettings(now).required) &&
    isDeepStrictEqual(qa(before), qa(now))
  );
}

/**
 * The assignments and acceptances a delivery needs. Pass `contract` only when the contract store
 * authorizes it; a version-1 head declares no surfaces and is ignored here.
 */
export function deriveRequired(input: RequiredInput): RequiredSet {
  const { config, changed } = input;
  const contract = input.contract?.schemaVersion === 2 ? input.contract : null;
  const review = reviewSettings(config);
  const needs = new Map<string, { paths: boolean; tags: string[] }>();
  const need = (role: string) => {
    const entry = needs.get(role) ?? { paths: false, tags: [] };
    needs.set(role, entry);
    return entry;
  };
  for (const entry of review.required)
    if (coveredPaths(entry.paths, changed).length > 0) need(entry.role).paths = true;
  if (contract !== null) {
    const second = new Set(review.second.tags);
    const tags = contract.risks.filter((tag) => second.has(tag));
    if (tags.length > 0) need(review.second.role).tags.push(...tags);
  }
  const qa = new Map<string, 'only' | 'also'>();
  if (fromVersion8(config))
    for (const entry of config.qa?.required ?? []) {
      if (!coveredPaths(entry.paths, changed).length) continue;
      qa.set(entry.role, needs.has(entry.role) ? 'also' : 'only');
      need(entry.role).paths = true;
    }
  const assignments: RequiredAssignment[] = [...needs]
    .map(([role, entry]) => ({
      role,
      paths: entry.paths,
      tags: sortedUnique(entry.tags),
      ...(qa.has(role) ? { qa: qa.get(role)! } : {}),
    }))
    .sort((a, b) => byString(a.role, b.role));
  // An owner surface needs an acceptance when the diff touches what it covers or its accepted
  // image; a regression surface only when its accepted image changes.
  const acceptances = (contract?.surfaces ?? [])
    .filter((surface) => {
      const baseline = coveredPaths(surface.baseline, changed).length > 0;
      if (surface.mode === 'regression') return baseline;
      return baseline || coveredPaths(surface.paths, changed).length > 0;
    })
    .map((surface) => surface.id);
  return { assignments, acceptances: sortedUnique(acceptances) };
}
