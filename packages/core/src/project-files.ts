// Files of the project a stack adapter answers for (record 0004 decisions 1 and 10, record 0001
// decision 6): the launchers of the project's own tools, found by Node's resolver from the
// project's root and contained in its checkout. Stack and runner adapters share this through the
// kernel, since they never import each other (dependency table row 3).
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path, {
  delimiter,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';

/**
 * Whether `target` lies strictly below `root` in the path syntax of `paths` (the platform's by
 * default). The relation is the platform's own: a path on another drive or share, which
 * `relative` can only answer absolute, and any path that climbs out are outside.
 */
export function isInside(
  root: string,
  target: string,
  paths: {
    relative(from: string, to: string): string;
    isAbsolute(path: string): boolean;
    readonly sep: '\\' | '/';
  } = path,
): boolean {
  const between = paths.relative(root, target);
  return (
    between !== '' &&
    !paths.isAbsolute(between) &&
    between !== '..' &&
    !between.startsWith('..' + paths.sep)
  );
}

// A linked checkout has a .git file. Locate it without starting Git.
export function checkoutOf(root: string): string | null {
  let folder = resolve(root);
  for (;;) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) return folder;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
}

const packages = /(?:^|[\\/])node_modules(?:[\\/]|$)/iu;

// npm puts the checkout's and its ancestors' package bins on PATH. An independent
// installer (for example pnpm/action-setup) can also have node_modules in its path.
function projectPackages(roots: readonly string[], file: string): boolean {
  if (/(?:^|[\\/])(?:_npx|node-gyp-bin)(?:[\\/]|$)/iu.test(file)) return true;
  if (!packages.test(file)) return false;
  let folder = resolve(file);
  for (;;) {
    const parent = dirname(folder);
    if (parent === folder) return false;
    if (
      path.basename(folder).toLowerCase() === 'node_modules' &&
      roots.some((root) => isInside(parent, root))
    )
      return true;
    folder = parent;
  }
}

// A linked dependency tree need not be spelled node_modules at its destination.
function dependencyRoots(roots: readonly string[]) {
  const seen = new Set<string>();
  const linked = new Set<string>();
  for (const root of roots) {
    for (let dir = resolve(root); !seen.has(dir); dir = dirname(dir)) {
      seen.add(dir);
      const modules = join(dir, 'node_modules');
      for (const folder of [modules, join(modules, '.bin')]) {
        try {
          linked.add(realpathSync.native(folder));
        } catch {
          // Missing package directories contribute no alternate path.
        }
      }
    }
  }
  return [...linked];
}

const globalPackages = /(?:^|[\\/])lib[\\/]node_modules(?:[\\/]|$)/iu;

// On Unix, Node installs links in <prefix>/bin to programs in <prefix>/lib/node_modules. The entry on
// PATH may itself be a link to such an installation: Homebrew's Cellar, a Nix store, Node below /opt.
// So the installation that holds the file decides, by its own launcher of this name.
function globalLauncher(name: string, file: string): boolean {
  if (process.platform === 'win32') return false;
  const [, prefix, target] = /^(.*?)\/lib\/node_modules\/(.+)$/isu.exec(file) ?? [];
  if (!target || target.startsWith('.') || packages.test(target)) return false;
  return realpathSync.native(join(prefix || '/', 'bin', name)) === file;
}

/** Check both the path used to launch the program and the file behind any links. */
export function programOnPath(
  checkouts: readonly string[],
  names: readonly string[],
  path: string | undefined,
  usual: readonly string[] = [],
): { readonly found: string; readonly file: string } | null {
  let roots: string[];
  try {
    roots = checkouts.flatMap((root) => [root, realpathSync.native(root)]);
  } catch {
    return null;
  }
  const excludedRoots = [...roots, ...dependencyRoots(roots)];
  const inCheckout = (file: string) =>
    excludedRoots.some((root) => relative(root, file) === '' || isInside(root, file));
  const excluded = (file: string) => inCheckout(file) || projectPackages(roots, file);
  for (const folder of [...usual, ...(path ?? '').split(delimiter)]) {
    // A relative entry can name a different program when the child starts in another directory.
    if (!isAbsolute(folder) || (process.platform === 'win32' && parse(folder).root.length < 2))
      continue;
    if (excluded(folder) || globalPackages.test(folder)) continue;
    for (const name of names) {
      const found = join(folder, name);
      try {
        if (!statSync(found).isFile()) continue;
        const directory = realpathSync.native(folder);
        const file = realpathSync.native(found);
        if (excluded(directory) || globalPackages.test(directory) || excluded(file)) continue;
        if (globalPackages.test(file) && !globalLauncher(name, file)) continue;
        if (process.platform !== 'win32') accessSync(found, constants.X_OK);
        return { found, file };
      } catch {
        // A missing or inaccessible candidate does not hide a later installation.
      }
    }
  }
  return null;
}

/** A relative path the step argument grammar carries: no `.` or `..` segment, no leading `-`/`+`. */
const carriedPath =
  /^(?:(?![-+])(?!\.\.?(?:\/|$))[A-Za-z0-9._+-]+\/)*(?![-+])(?!\.\.?$)[A-Za-z0-9._+-]+$/u;

export type PackageBin =
  | { readonly outcome: 'found'; readonly version: string; readonly launcher: string }
  | { readonly outcome: 'absent' | 'outside' | 'unreadable' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The launcher `bin` of the package `name` that Node's resolver finds from the project's root, as
 * a path relative to the root. The manifest and the launcher must really lie inside the checkout (a
 * package folder linked inside it, as pnpm links it, is inside) and the launcher must be a regular
 * file; else `outside` or `unreadable`, never a launcher. With `carried` (the default) the path
 * must also be one the step argument grammar carries; the core, which resolves a tool name to a
 * launcher itself, asks without it. With `folder` (a workspace member, relative to the root with
 * `/`) the resolver starts in that folder, the package's lexical path and the launcher must lie
 * inside it and the launcher is relative to it, while the real files must lie inside the checkout.
 */
export function findPackageBin(
  root: string,
  name: string,
  bin: string,
  options: { readonly carried?: boolean; readonly folder?: string } = {},
): PackageBin {
  const from = options.folder === undefined ? root : join(root, ...options.folder.split('/'));
  if (from !== root && !isInside(root, from)) return { outcome: 'outside' };
  const resolver = createRequire(join(from, 'package.json'));
  let resolved: string;
  try {
    resolved = resolver.resolve(`${name}/package.json`);
  } catch {
    return { outcome: 'absent' };
  }
  // Node answers the real path; the lexical path is the first lookup folder that holds the
  // package, and both must name the same file inside the checkout.
  const lookup = (resolver.resolve.paths(name) ?? []).find((candidate) =>
    existsSync(join(candidate, name, 'package.json')),
  );
  if (lookup === undefined) return { outcome: 'unreadable' };
  const lexical = join(lookup, name, 'package.json');
  const realRoot = realpathSync(root);
  let manifest: unknown;
  try {
    if (realpathSync(lexical) !== realpathSync(resolved)) return { outcome: 'unreadable' };
    if (!isInside(from, lexical) || !isInside(realRoot, realpathSync(resolved)))
      return { outcome: 'outside' };
    manifest = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch {
    return { outcome: 'unreadable' };
  }
  if (!isRecord(manifest) || manifest['name'] !== name) return { outcome: 'unreadable' };
  const version = manifest['version'];
  const bins = manifest['bin'];
  const entry = typeof bins === 'string' ? bins : isRecord(bins) ? bins[bin] : undefined;
  if (typeof version !== 'string' || typeof entry !== 'string') return { outcome: 'unreadable' };
  const lexicalLauncher = join(dirname(lexical), entry);
  const launcher = relative(from, lexicalLauncher).split(sep).join('/');
  if (!isInside(from, lexicalLauncher)) return { outcome: 'outside' };
  if ((options.carried ?? true) && !carriedPath.test(launcher)) return { outcome: 'outside' };
  // What runs is the file the launcher really is: a regular file inside the checkout.
  try {
    const real = realpathSync(lexicalLauncher);
    if (!isInside(realRoot, real)) return { outcome: 'outside' };
    if (!statSync(real).isFile()) return { outcome: 'unreadable' };
  } catch {
    return { outcome: 'unreadable' };
  }
  return { outcome: 'found', version, launcher };
}

/** The project's `package.json` as npm and pnpm read it (`JSON.parse`), or `null` when broken. */
export function readProjectManifest(root: string): Record<string, unknown> | null {
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    return isRecord(manifest) ? manifest : null;
  } catch {
    return null;
  }
}

/**
 * Whether the project names `name` among its dependencies or development dependencies; `null`
 * when a dependency field is not an object or the entry for `name` is not a version string, as
 * npm and pnpm refuse such a manifest.
 */
export function dependsOn(
  manifest: Readonly<Record<string, unknown>>,
  name: string,
): boolean | null {
  let found = false;
  for (const field of ['dependencies', 'devDependencies']) {
    if (!Object.hasOwn(manifest, field)) continue;
    const entries = manifest[field];
    if (!isRecord(entries)) return null;
    if (!Object.hasOwn(entries, name)) continue;
    if (typeof entries[name] !== 'string') return null;
    found = true;
  }
  return found;
}

/**
 * Whether one of the manifest's scripts names the tool `tool` as a word (a name not joined to
 * letters, digits, `_` or `-` on either side, so a path to the tool counts too); `null` when
 * `scripts` is not an object of strings, as npm and pnpm refuse it. A runner that finds no
 * declaration of its tool still cannot answer "no tests" for a folder whose scripts run it.
 */
export function scriptsName(
  manifest: Readonly<Record<string, unknown>>,
  tool: string,
): boolean | null {
  if (!Object.hasOwn(manifest, 'scripts')) return false;
  const scripts = manifest['scripts'];
  if (!isRecord(scripts)) return null;
  const word = new RegExp(
    `(?<![A-Za-z0-9_-])${tool.replace(/[^A-Za-z0-9]/gu, '[$&]')}(?![A-Za-z0-9_-])`,
    'u',
  );
  let named = false;
  for (const script of Object.values(scripts)) {
    if (typeof script !== 'string') return null;
    if (word.test(script)) named = true;
  }
  return named;
}
