// Path prefixes. TEMPORARY copy of the rule of verify's step input scopes (`inputsDigest` in
// `packages/verify/src/execution.ts`): a prefix ending in `/` covers every path below that folder,
// any other prefix exactly that path, and `repository` every path. The composition of the gate
// with the stores replaces this copy with a single export of `@temrax/verify`.
import type { PathScope } from '@temrax/schema/verify';

/** Whether `prefix` covers `path`. */
export function covers(prefix: string, path: string): boolean {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

/** The paths of `changed` that `scope` covers, in the order of `changed`. */
export function coveredPaths(scope: PathScope, changed: readonly string[]): string[] {
  if (scope === 'repository') return [...changed];
  return changed.filter((path) => scope.some((prefix) => covers(prefix, path)));
}
