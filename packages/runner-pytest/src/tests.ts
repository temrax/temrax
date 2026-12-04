// The candidate test files of a pytest project, found as pytest finds them by default: below the
// checkout, `test_*.py` and `*_test.py` (its `python_files`) and doctest files `test*.txt` (its
// `--doctest-glob`), names matched without regard to case as pytest matches them on Windows;
// directories its default `norecursedirs` names, virtual environments and `__pycache__` skipped.
// Links are not followed. The project's configuration and `conftest.py` files are not evaluated:
// pytest's own listing decides which candidates run, and a file it collects that is not a candidate
// fails the listing.
import { lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import stepV1 from '@temrax/schema/verify-step-v1.schema.json' with { type: 'json' };
import { membersCollide } from './evidence.ts';

/** The project's candidate test files, sorted; `unknown` when they cannot be named. */
export type PytestFiles =
  | { readonly outcome: 'found'; readonly files: readonly string[] }
  | { readonly outcome: 'unknown' };

/** At most this many candidates: the members one step can carry. */
export const maximumTestFiles = 4096;
/** At most this many directory entries are looked at; a larger checkout is unknown. */
export const maximumEntries = 200_000;

const repositoryPath = new RegExp(stepV1.$defs.path.pattern, 'u');
const testModule = /^(?:test_.*|.*_test)\.py$/iu;
const doctestFile = /^test.*\.txt$/iu;
/** pytest's default `norecursedirs` without its wildcard entries. */
const skippedNames: ReadonlySet<string> = new Set([
  '_darcs',
  'build',
  'CVS',
  'dist',
  'node_modules',
  'venv',
  '{arch}',
  '__pycache__',
]);

/**
 * Whether pytest skips the directory `name` by default: `*.egg`, `.*` and the names above. Matched
 * with case, so a folder only pytest on Windows skips stays searched: a candidate too many has no
 * cases, one too few would fail the listing.
 */
function skipsDirectory(name: string): boolean {
  return name.startsWith('.') || name.endsWith('.egg') || skippedNames.has(name);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A virtual environment, as pytest recognizes one: `pyvenv.cfg` or `conda-meta/history`. */
function isVirtualEnvironment(folder: string): boolean {
  return isFile(join(folder, 'pyvenv.cfg')) || isFile(join(folder, 'conda-meta', 'history'));
}

/**
 * Whether `path` can be a member: a repository path the records carry, well-formed, and without
 * `[` (pytest versions differ in how they split a node ID at a bracket in its path).
 */
export function isCandidatePath(path: string): boolean {
  return path.isWellFormed() && repositoryPath.test(path) && !path.includes('[');
}

export function findPytestFiles(root: string): PytestFiles {
  const files: string[] = [];
  let entries = 0;
  const visit = (folder: string, prefix: string): boolean => {
    let listed;
    try {
      listed = readdirSync(join(root, folder), { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of listed) {
      entries += 1;
      if (entries > maximumEntries) return false;
      const path = prefix + entry.name;
      // A link is not followed: what pytest finds through one fails the listing.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skipsDirectory(entry.name) || isVirtualEnvironment(join(root, path))) continue;
        if (!visit(path, path + '/')) return false;
      } else if (entry.isFile() && (testModule.test(entry.name) || doctestFile.test(entry.name))) {
        if (!isCandidatePath(path)) return false;
        files.push(path);
        if (files.length > maximumTestFiles) return false;
      }
    }
    return true;
  };
  try {
    if (!lstatSync(root).isDirectory()) return { outcome: 'unknown' };
  } catch {
    return { outcome: 'unknown' };
  }
  if (!visit('', '')) return { outcome: 'unknown' };
  // Candidates whose cases pytest could write alike cannot be told apart in its report.
  if (membersCollide(files)) return { outcome: 'unknown' };
  return { outcome: 'found', files: [...new Set(files)].sort() };
}
