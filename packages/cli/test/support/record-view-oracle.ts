// Hand-written from the stored-record rule in config-v6-provider-data.md. No production imports.
// The narrow review saw only the candidate side. "removed" existed only on the base, "kept"
// exists on both sides and "added" only on the candidate. "changed" lifts that restriction.
// An absent release is tested with a previously full view so a global fallback would count it.
export const cases = [
  // Current release, head, base movement, expected validity or ordered causes.
  ['full', 'same', 'none', ['effective']],
  ['narrow', 'same', 'none', ['effective']],
  ['changed', 'same', 'none', ['view_changed']],
  ['absent', 'same', 'none', ['view_refused']],
  ['full', 'same', 'removed', ['base_moved_in_view']],
  ['narrow', 'same', 'removed', ['effective']],
  ['narrow', 'same', 'kept', ['base_moved_in_view']],
  ['narrow', 'same', 'added', ['base_moved_in_view']],
  ['full', 'empty', 'none', ['effective']],
  ['narrow', 'empty', 'none', ['effective']],
  ['absent', 'empty', 'none', ['view_refused']],
  ['full', 'new', 'none', ['head_changed']],
  ['narrow', 'new', 'removed', ['head_changed']],
  ['narrow', 'new', 'kept', ['head_changed', 'base_moved_in_view']],
  ['changed', 'new', 'added', ['head_changed', 'view_changed', 'base_moved_in_view']],
  ['absent', 'new', 'added', ['view_refused']],
] as const;
