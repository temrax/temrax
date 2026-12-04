// The project's own TypeScript compiler (REQ-STACK-007, record 0001 decision 7): found by Node's
// resolver from the project's root, never Temrax's own compiler. The static check runs its `tsc`
// launcher with the project's Node; a compiler outside the checkout, or one whose launcher path
// the argument grammar cannot carry, gives no step and the check is unknown, never passed.
// Containment is decided on real paths: a package folder linked inside the checkout (as pnpm links
// it) is inside; a manifest or launcher whose real file lies outside is not.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path, { dirname, join, relative, sep } from 'node:path';

export type ProjectCompiler =
  | { readonly outcome: 'found'; readonly version: string; readonly launcher: string }
  | { readonly outcome: 'absent' | 'outside' | 'unreadable' };

/** A relative path the step argument grammar carries: no `.` or `..` segment, no leading `-`/`+`. */
const carriedPath =
  /^(?:(?![-+])(?!\.\.?(?:\/|$))[A-Za-z0-9._+-]+\/)*(?![-+])(?!\.\.?$)[A-Za-z0-9._+-]+$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * Whether `target` lies strictly below `root` in the path syntax of `paths` (the platform's by
 * default). The relation is the platform's own: a path on another drive or share, which
 * `relative` can only answer absolute, and any path that climbs out are outside.
 */
export function isInside(
  root: string,
  target: string,
  paths: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'> = path,
): boolean {
  const between = paths.relative(root, target);
  return (
    between !== '' &&
    !paths.isAbsolute(between) &&
    between !== '..' &&
    !between.startsWith('..' + paths.sep)
  );
}

/** The `tsc` launcher of the `typescript` package the project's root resolves to. */
export function findProjectCompiler(root: string): ProjectCompiler {
  const resolver = createRequire(join(root, 'package.json'));
  let resolved: string;
  try {
    resolved = resolver.resolve('typescript/package.json');
  } catch {
    return { outcome: 'absent' };
  }
  // Node answers the real path; the lexical path is the first lookup folder that holds the
  // package, and both must name the same file inside the checkout.
  const folder = (resolver.resolve.paths('typescript') ?? []).find((candidate) =>
    existsSync(join(candidate, 'typescript', 'package.json')),
  );
  if (folder === undefined) return { outcome: 'unreadable' };
  const lexical = join(folder, 'typescript', 'package.json');
  const realRoot = realpathSync(root);
  let manifest: unknown;
  try {
    if (realpathSync(lexical) !== realpathSync(resolved)) return { outcome: 'unreadable' };
    if (!isInside(root, lexical) || !isInside(realRoot, realpathSync(resolved)))
      return { outcome: 'outside' };
    manifest = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch {
    return { outcome: 'unreadable' };
  }
  if (!isRecord(manifest) || manifest['name'] !== 'typescript') return { outcome: 'unreadable' };
  const version = manifest['version'];
  const bin = manifest['bin'];
  const tsc = typeof bin === 'string' ? bin : isRecord(bin) ? bin['tsc'] : undefined;
  if (typeof version !== 'string' || typeof tsc !== 'string') return { outcome: 'unreadable' };
  const lexicalLauncher = join(dirname(lexical), tsc);
  const launcher = relative(root, lexicalLauncher).split(sep).join('/');
  if (!isInside(root, lexicalLauncher) || !carriedPath.test(launcher))
    return { outcome: 'outside' };
  // What runs is the file the launcher really is: a regular file inside the checkout, however
  // the package's folders are linked.
  try {
    const real = realpathSync(lexicalLauncher);
    if (!isInside(realRoot, real)) return { outcome: 'outside' };
    if (!statSync(real).isFile()) return { outcome: 'unreadable' };
  } catch {
    return { outcome: 'unreadable' };
  }
  return { outcome: 'found', version, launcher };
}
