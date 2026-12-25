// Verify and the queue gate use the same rule for a mixed change (REQ-VERIFY-017, REQ-PROC-010).
// The installation, the trusted caller and the base supply the rules. The candidate supplies none.
import { reviewSettings, type EffectiveConfig } from '@temrax/core/config';
import type { PathScope } from '@temrax/schema/verify';

export type RuleKind = 'configuration' | 'ci' | 'hooks' | 'rule_text';

// Windows drops trailing dots and spaces and compares names without case. Compare both sides
// of a change that way, keeping the original spelling for the verdict.
function folded(path: string): string[] {
  return path.split('/').map((segment) => segment.replace(/[. ]+$/u, '').toLowerCase());
}

function foldedPath(path: string): string {
  return folded(path).join('/');
}

const ruleTextNames: ReadonlySet<string> = new Set([
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
]);
// A workspace can start in a subfolder. A link can replace any of these folders.
const workspaceFolders: ReadonlySet<string> = new Set([
  '.gemini',
  '.agents',
  '.agent',
  '_agents',
  '_agent',
]);
const rootFolders: ReadonlyMap<string, RuleKind> = new Map([
  ['.temrax', 'configuration'],
  ['.github', 'ci'],
  ['.githooks', 'hooks'],
  ['.husky', 'hooks'],
  ['.claude', 'rule_text'],
  ['.codex', 'rule_text'],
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
  if (ruleTextNames.has(segments.at(-1)!) || segments.some((name) => workspaceFolders.has(name)))
    return 'rule_text';
  return null;
}

/** A folder prefix also covers the folder itself, since a link can replace it. */
export function enforcingCovers(prefix: string, path: string): boolean {
  const target = foldedPath(path);
  if (!prefix.endsWith('/')) return target === foldedPath(prefix);
  const folder = foldedPath(prefix.slice(0, -1));
  return target === folder || target.startsWith(`${folder}/`);
}

/** The paths of `changed` that `scope` covers, in the order of `changed`. */
export function coveredPaths(scope: PathScope, changed: readonly string[]): string[] {
  if (scope === 'repository') return [...changed];
  return changed.filter((path) => scope.some((prefix) => enforcingCovers(prefix, path)));
}

export type ChangeKind = 'none' | 'product' | 'rule' | 'mixed';

export interface ChangeClass {
  readonly kind: ChangeKind;
  /** The changed paths on each side, in the order of the input. */
  readonly rule: readonly string[];
  readonly product: readonly string[];
}

/**
 * Rule paths and the caller's enforcing paths take precedence, even when they require review.
 * Outside that side only a required review in the base configuration makes a path product code.
 */
export function classifyChange(
  changed: readonly string[],
  config: EffectiveConfig,
  enforcing: readonly string[],
): ChangeClass {
  const required = reviewSettings(config).required;
  const rule: string[] = [];
  const product: string[] = [];
  for (const path of changed) {
    if (ruleKindOf(path) !== null || enforcing.some((prefix) => enforcingCovers(prefix, path))) {
      rule.push(path);
      continue;
    }
    if (
      required.some(
        ({ paths }) =>
          paths === 'repository' || paths.some((prefix) => enforcingCovers(prefix, path)),
      )
    )
      product.push(path);
  }
  const kind: ChangeKind =
    rule.length === 0
      ? product.length === 0
        ? 'none'
        : 'product'
      : product.length === 0
        ? 'rule'
        : 'mixed';
  return { kind, rule, product };
}

/** One answer of the stack adapter's layout: a path class, or `null` for an unmapped path. */
export interface PathClass {
  readonly path: string;
  readonly class: string | null;
}

export type GuardVerdict =
  | { readonly outcome: 'passed'; readonly kind: Exclude<ChangeKind, 'mixed'> }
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
 * Check the adapter's layout of exactly the changed paths before judging the change.
 * Its classes describe the stack for planning and have no say in review coverage.
 */
export function mixedChangeGuard(
  changed: readonly string[],
  layout: unknown,
  config: EffectiveConfig,
  enforcing: readonly string[],
): GuardVerdict {
  if (!isLayout(layout)) return { outcome: 'refused', reason: 'invalid_layout' };
  const paths = new Set(layout.map((entry) => entry.path));
  const named = new Set(changed);
  if (
    paths.size !== layout.length ||
    named.size !== changed.length ||
    paths.size !== named.size ||
    changed.some((path) => !paths.has(path))
  )
    return { outcome: 'refused', reason: 'layout_incomplete' };
  const { kind, rule: rules, product } = classifyChange(changed, config, enforcing);
  if (kind === 'mixed') return { outcome: 'refused', reason: 'mixed_change', rules, product };
  return { outcome: 'passed', kind };
}
