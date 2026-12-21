// When a verdict still counts (REQ-REVIEW-006): only while the head and the view are unchanged and no
// base change touches a file of the view. Otherwise the same role reviews the delta. Pure: the
// caller reads the current state from Git and the router. `docs/design/verdict-record.md` is the
// note.
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import type { CurrentReview, StaleCause, Validity } from './verdict-types.ts';

/** Sorted by JavaScript string order (UTF-16 code units), without duplicates. */
const sortedUnique = (paths: readonly string[]) => [...new Set(paths)].sort();

// The paths only one of the two views holds; when both hold the same paths, only content or
// omissions changed, and the whole view is reviewed again.
function viewDelta(recorded: readonly string[], current: readonly string[]): string[] {
  const before = new Set(recorded);
  const after = new Set(current);
  const changed = [
    ...current.filter((path) => !before.has(path)),
    ...recorded.filter((path) => !after.has(path)),
  ];
  return sortedUnique(changed.length > 0 ? changed : current);
}

/**
 * Whether a verdict or a role result is still effective for the pull request now, or stale with its
 * delta; only the record's binding is read.
 */
export function verdictValidity(
  verdict: Pick<Verdict | RoleResult, 'binding'> & { readonly kind?: 'verdict' | 'role-result' },
  current: CurrentReview,
): Validity {
  const { binding } = verdict;
  const reasons: StaleCause[] = [];
  if (
    current.head !== binding.head &&
    (verdict.kind !== 'verdict' || current.headChanges.length > 0)
  )
    reasons.push({ code: 'head_changed', paths: sortedUnique(current.headChanges) });
  if (
    current.view.sha256 !== binding.view.sha256 ||
    current.view.paths.length !== binding.view.paths.length ||
    binding.view.paths.some((path, index) => path !== current.view.paths[index])
  )
    reasons.push({
      code: 'view_changed',
      paths: viewDelta(binding.view.paths, current.view.paths),
    });
  if (current.base !== binding.base) {
    const viewed = new Set(binding.view.paths);
    const touched = current.baseChanges.filter((path) => viewed.has(path));
    // A base move outside the view keeps the verdict effective.
    if (touched.length > 0)
      reasons.push({ code: 'base_moved_in_view', paths: sortedUnique(touched) });
  }
  if (reasons.length === 0) return { status: 'effective' };
  return {
    status: 'stale',
    reasons,
    delta: {
      role: binding.assignment.role,
      paths: sortedUnique(reasons.flatMap((reason) => reason.paths)),
    },
  };
}
