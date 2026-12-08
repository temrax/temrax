// Path prefixes, the one rule of a step's input scope and of the gate's path classes and surfaces:
// a prefix ending in `/` covers every path below that folder, any other prefix exactly that path,
// and the scope `repository` every path.
import type { PathScope } from '@temrax/schema/verify';

/** Whether `prefix` covers `path`. */
export function prefixCovers(prefix: string, path: string): boolean {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

/** Whether `scope` covers `path`. */
export function scopeCovers(scope: PathScope, path: string): boolean {
  return scope === 'repository' || scope.some((prefix) => prefixCovers(prefix, path));
}
