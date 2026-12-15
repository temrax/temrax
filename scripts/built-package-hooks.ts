import { appendFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Loaded with `node --import` by `release.ts suite`: every module that resolves into a shipped
// workspace package's sources is replaced by the file the packed tarball ships, so the package
// tests run against the built package. Tests and other files stay where they are.

export interface BuiltPackages {
  /** The repository's `packages` folder. */
  readonly packagesRoot: string;
  /** Folder name in `packages` → the extracted tarball (`<consumer>/node_modules/<name>`). */
  readonly folders: Readonly<Record<string, string>>;
  /** Every replaced module is appended here, one line per load, for the run's evidence. */
  readonly log: string;
}

/**
 * Returns the shipped file that replaces `file`, or undefined when `file` is not part of a shipped
 * package. Throws when a source file of a shipped package has no shipped counterpart.
 */
export function builtTarget(file: string, built: BuiltPackages): string | undefined {
  const path = relative(built.packagesRoot, file);
  if (path.startsWith('..') || path === '') return undefined;
  const [folder, ...rest] = path.split(sep);
  const extracted = folder === undefined ? undefined : built.folders[folder];
  if (extracted === undefined) return undefined;
  const inner = rest.join('/');
  if (inner.startsWith('test/') || inner.startsWith('node_modules/')) return undefined;
  const target =
    inner.startsWith('src/') && inner.endsWith('.ts') && !inner.endsWith('.d.ts')
      ? join(extracted, 'dist', inner.slice(0, -'.ts'.length) + '.js')
      : existsSync(join(extracted, inner))
        ? join(extracted, inner)
        : join(extracted, 'dist', inner);
  if (!existsSync(target)) throw new Error(`Not shipped in the packed ${folder} package: ${inner}`);
  return target;
}

const settings = process.env['TEMRAX_BUILT_PACKAGES'];
if (settings !== undefined) {
  const built = JSON.parse(settings) as BuiltPackages;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (!result.url.startsWith('file:')) return result;
      const source = fileURLToPath(result.url);
      const target = builtTarget(source, built);
      if (target === undefined) return result;
      const shown = relative(built.packagesRoot, source).split(sep).join('/');
      appendFileSync(built.log, `${process.pid} ${shown}\n`);
      // The shipped file is JavaScript of a module package; never strip types from it.
      const format = target.endsWith('.js') ? 'module' : result.format;
      // Query and fragment distinguish module instances with different test doubles.
      const original = new URL(result.url);
      const packed = pathToFileURL(target);
      packed.search = original.search;
      packed.hash = original.hash;
      return { ...result, url: packed.href, format };
    },
  });
}
