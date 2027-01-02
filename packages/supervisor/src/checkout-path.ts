import { existsSync, realpathSync } from 'node:fs';
import { devNull, homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

function bothPaths(folder: string): string[] {
  const absolute = resolve(folder);
  try {
    const real = realpathSync.native(folder);
    if (real !== absolute) return [absolute, real];
  } catch {
    // A missing directory still has a location in the checkout.
  }
  return [absolute];
}

function checkoutRoots(repository?: string): Set<string> {
  const roots = new Set<string>();
  const home = new Set(bothPaths(homedir()));
  for (const start of bothPaths(repository ?? process.cwd())) {
    if (repository !== undefined) roots.add(start);
    // npm exec prepends tools from enclosing projects too. A home can itself have a .git.
    for (let dir = start; dirname(dir) !== dir && !home.has(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) {
        for (const path of bothPaths(dir)) roots.add(path);
      }
    }
  }
  return roots;
}

function outside(root: string, path: string): boolean {
  const below = relative(root, path);
  return below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below);
}

/** Keep host tools in their original order when Git looks for SSH or the helper build looks for cc. */
export function withoutCheckoutPath(
  environment: Readonly<NodeJS.ProcessEnv>,
  repository?: string,
): NodeJS.ProcessEnv {
  const env = { ...environment };
  const roots = [...checkoutRoots(repository)];
  const keep = (folder: string) =>
    isAbsolute(folder) &&
    bothPaths(folder).every((path) => roots.every((root) => outside(root, path)));
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() !== 'PATH' || value === undefined) continue;
    // An empty PATH component would put the working directory back in the search.
    env[key] = value.split(delimiter).filter(keep).join(delimiter) || devNull;
  }
  return env;
}
