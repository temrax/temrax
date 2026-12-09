// What a change holds, for the merge queue run (REQ-VERIFY-017, REQ-PROC-010): its rule side, the
// paths of the base's guard list and the enforcing paths the caller names, and its product code,
// the paths a required review of the base configuration covers outside the rule side. A rule pull
// request changes rules without product code; a change with both is `mixed`. Documents and tests
// that no required review covers are neutral. `docs/design/queue-gate.md` is the note.
import { reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { ruleKindOf, scopeCovers } from '@temrax/verify';

export type ChangeKind = 'none' | 'product' | 'rule' | 'mixed';

export interface ChangeClass {
  readonly kind: ChangeKind;
  /** The changed paths on the rule side, in the order of `changed`. */
  readonly rule: readonly string[];
  /** The changed product paths, in the order of `changed`. */
  readonly product: readonly string[];
}

// Windows drops trailing dots and spaces of a name and compares names without case: a path counts
// as an enforcing path when it would open one on any supported platform, as the guard reads its
// rule paths.
function folded(path: string): string {
  return path
    .split('/')
    .map((segment) => segment.replace(/[. ]+$/u, '').toLowerCase())
    .join('/');
}

/**
 * Whether an enforcing path prefix covers `path`: a prefix ending in `/` covers its folder itself
 * (a link of that name replaces the whole folder) and every path below it, any other prefix exactly
 * that path; both compared folded.
 */
export function enforcingCovers(prefix: string, path: string): boolean {
  const target = folded(path);
  if (!prefix.endsWith('/')) return target === folded(prefix);
  const folder = folded(prefix.slice(0, -1));
  return target === folder || target.startsWith(`${folder}/`);
}

/**
 * The paths of `changed` on the rule side and in product code, and the kind of the change. Pure.
 * `config` is the base's effective configuration; `enforcing` the enforcing path prefixes, which
 * live with the caller, never with the candidate.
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
    if (ruleKindOf(path) !== null || enforcing.some((prefix) => enforcingCovers(prefix, path)))
      rule.push(path);
    else if (required.some((entry) => scopeCovers(entry.paths, path))) product.push(path);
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
