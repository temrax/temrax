// The mixed-change guard (REQ-VERIFY-017): a change that touches product code together with
// selection, approval or procedure rules, configuration, rule text or CI is refused with its paths
// as the reason; a change of rules alone, or of product code alone, passes. Rule paths are this
// installation's fixed list, never the candidate's; product code is what the trusted stack adapter
// maps to a path class.

export type RuleKind = 'configuration' | 'ci' | 'hooks' | 'rule_text';

// Windows drops trailing dots and spaces of a name and compares names without case: a path counts
// as a rule path when it would open one on any supported platform.
function folded(path: string): string[] {
  return path.split('/').map((segment) => segment.replace(/[. ]+$/u, '').toLowerCase());
}

const ruleTextNames: ReadonlySet<string> = new Set([
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
]);
const rootFolders: ReadonlyMap<string, RuleKind> = new Map([
  ['.temrax', 'configuration'],
  ['.github', 'ci'],
  ['.githooks', 'hooks'],
  ['.husky', 'hooks'],
  ['.claude', 'rule_text'],
  ['.codex', 'rule_text'],
  ['.agents', 'rule_text'],
]);
const rootFiles: ReadonlyMap<string, RuleKind> = new Map([
  ['temrax.config.json', 'configuration'],
  ['temrax.pin.json', 'configuration'],
]);

/** The kind of rule a repository path holds, or `null` for any other path. */
export function ruleKindOf(path: string): RuleKind | null {
  const segments = folded(path);
  const [first] = segments;
  // The root folder itself counts too: a link of that name replaces the whole folder.
  if (rootFolders.has(first!)) return rootFolders.get(first!)!;
  if (segments.length === 1 && rootFiles.has(first!)) return rootFiles.get(first!)!;
  if (ruleTextNames.has(segments.at(-1)!)) return 'rule_text';
  return null;
}

/** One answer of the stack adapter's layout: a path class, or `null` for an unmapped path. */
export interface PathClass {
  readonly path: string;
  readonly class: string | null;
}

export type GuardVerdict =
  | { readonly outcome: 'passed' }
  | { readonly outcome: 'refused'; readonly reason: 'invalid_layout' | 'layout_incomplete' }
  | {
      readonly outcome: 'refused';
      readonly reason: 'mixed_change';
      readonly rules: readonly string[];
      readonly product: readonly string[];
    };

// A path class is an identifier, as the stack protocol names them.
const pathClassForm = /^[a-z][a-z0-9_-]{0,63}$/u;

/** An answer read exactly: a list of plain records with exactly a string path and a class. */
function isLayout(layout: unknown): layout is readonly PathClass[] {
  return (
    Array.isArray(layout) &&
    layout.every((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
      const keys = Object.keys(entry);
      const path = Object.hasOwn(entry, 'path') ? (entry as PathClass).path : undefined;
      const value = Object.hasOwn(entry, 'class') ? (entry as PathClass).class : undefined;
      return (
        keys.length === 2 &&
        typeof path === 'string' &&
        (value === null || (typeof value === 'string' && pathClassForm.test(value)))
      );
    })
  );
}

/**
 * Judges a change by its changed paths and the adapter's layout of exactly those paths. A layout of
 * another form refuses `invalid_layout`; one that misses a changed path, names another one or names
 * one twice is incomplete, and refuses.
 */
export function mixedChangeGuard(changed: readonly string[], layout: unknown): GuardVerdict {
  if (!isLayout(layout)) return { outcome: 'refused', reason: 'invalid_layout' };
  const classes = new Map(layout.map((entry) => [entry.path, entry.class]));
  const named = new Set(changed);
  if (
    classes.size !== layout.length ||
    named.size !== changed.length ||
    classes.size !== named.size ||
    changed.some((path) => !classes.has(path))
  )
    return { outcome: 'refused', reason: 'layout_incomplete' };
  const rules = changed.filter((path) => ruleKindOf(path) !== null);
  const product = changed.filter((path) => ruleKindOf(path) === null && classes.get(path) !== null);
  if (rules.length > 0 && product.length > 0)
    return { outcome: 'refused', reason: 'mixed_change', rules, product };
  return { outcome: 'passed' };
}
