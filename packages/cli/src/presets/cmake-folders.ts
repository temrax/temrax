// Which folders of a repository are CMake projects of their own. CTest runs the tests of one build
// only, so the tests of a project that no other one adds would be left out without a word.
import { posix } from 'node:path';

export interface CMakeFile {
  readonly path: string;
  readonly text: string;
}

const addedFolder = /^[ \t]*add_subdirectory\s*\(\s*"?([^\s")]+)/gimu;
const projectCall = /^[ \t]*project\s*\(/imu;

/** Whether `folder` is `parent` or lies below it. */
export const isWithin = (folder: string, parent: string) =>
  parent === '.' || folder === parent || folder.startsWith(`${parent}/`);

/** Whether one of the `files` adds `folder` to its build. A name with a variable may mean it. */
const isAdded = (folder: string, files: readonly CMakeFile[]) =>
  files.some(({ path, text }) => {
    const place = posix.dirname(path);
    return (
      place !== folder &&
      isWithin(folder, place) &&
      [...text.matchAll(addedFolder)].some(
        ([, name]) => name!.includes('$') || posix.join(place, name!, '.') === folder,
      )
    );
  });

/** The folders with a `project()` that nothing adds and that hold one of the `registered` tests. */
export function standaloneFolders(
  files: readonly CMakeFile[],
  registered: readonly CMakeFile[],
): readonly string[] {
  const alone = files
    .filter(({ path, text }) => posix.basename(path) === 'CMakeLists.txt' && projectCall.test(text))
    .map(({ path }) => posix.dirname(path))
    .filter((folder) => folder === '.' || !isAdded(folder, files))
    .sort((one, other) => other.length - one.length);
  const holders = registered.flatMap(({ path }) => {
    const nearest = alone.find((folder) => isWithin(posix.dirname(path), folder));
    return nearest === undefined ? [] : [nearest];
  });
  return [...new Set(holders)].sort();
}

/** Of the project folders the nearest one above each of the `tests`, counted. */
export function testsPerFolder(
  folders: readonly string[],
  tests: readonly string[],
): ReadonlyMap<string, number> {
  const nearestFirst = folders.toSorted((one, other) => other.length - one.length);
  const counts = new Map<string, number>();
  for (const path of tests) {
    const folder = nearestFirst.find((parent) => isWithin(posix.dirname(path), parent));
    if (folder !== undefined) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return counts;
}

const projectFile = /(?:^|\/)(?:CMakeLists\.txt|meson\.build)$/u;
/** Folders whose build files belong to a sample or to the data of a test. */
const sampleFolder = /(?:^|\/)(?:tests?|__tests__|testdata|fixtures|examples?|samples?|docs)\//u;
const onlyInTests = /^tests?\/[^/]*$/u;

/** The outermost folders with a CMake or Meson file, for a root that has neither. */
export function outermostProjects(paths: readonly string[]): readonly string[] {
  const all = paths.filter((path) => projectFile.test(path));
  const own = all.filter((path) => !sampleFolder.test(path));
  // A library of headers builds nothing itself, so its only project is often the one of its tests.
  const files = own.length > 0 || !all.every((path) => onlyInTests.test(path)) ? own : all;
  const folders = [...new Set(files.map((path) => posix.dirname(path)))];
  return folders
    .filter((folder) => !folders.some((other) => other !== folder && isWithin(folder, other)))
    .sort();
}

const cmakePiece = /"(?:[^"\\]|\\[\s\S])*"|#?\[(=*)\[[\s\S]*?\]\1\]|#[^\n]*|[()]|[^\s"#()]+/gu;
const cmakeBuiltinVar =
  /^(?:CMAKE_|CTEST_|CPACK_|PROJECT_|APPLE$|UNIX$|WIN32$|MSVC|MINGW|CYGWIN|BORLAND|ENV$|CACHE$|ARGV\d*$|ARGC$|ARGN$)/u;
const bareCmakeId = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const leadingVarRef = /^"?\$\{([A-Za-z_][A-Za-z0-9_]*)\}/u;
const anyVarRef = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;
const subdirKeyword = /^(?:EXCLUDE_FROM_ALL|SYSTEM)$/iu;
const definingCommand =
  /^(?:set|option|cmake_dependent_option|find_path|find_file|find_library|find_program|foreach|unset)$/u;
const stripQuotes = (word: string) =>
  word.length >= 2 && word.startsWith('"') && word.endsWith('"') ? word.slice(1, -1) : word;

interface ParsedCall {
  readonly name: string;
  readonly words: readonly string[];
}

function parseCalls(text: string): readonly ParsedCall[] {
  const calls: ParsedCall[] = [];
  let name = '';
  let words: string[] | null = null;
  let depth = 0;
  for (const [word] of text.matchAll(cmakePiece)) {
    if (word.startsWith('#')) continue;
    if (words === null) {
      if (word === '(') [words, depth] = [[], 1];
      else name = word.toLowerCase();
      continue;
    }
    if (word === '(') depth += 1;
    if (word === ')') depth -= 1;
    if (depth > 0) words.push(word);
    else {
      calls.push({ name, words });
      words = null;
    }
  }
  return calls;
}

/**
 * External path variables that a CMake project expects from a caller (for example `-DFOO_DIR=...`
 * prepared by Gradle or another outer build) and never defines itself. Detected from:
 * 1. `add_subdirectory(${VAR}... <binary_dir>)` (explicit binary_dir proves an out-of-tree path),
 * 2. in-place `file(TO_CMAKE_PATH|TO_NATIVE_PATH "${VAR}" VAR)` normalization of an undefined var,
 * 3. `if(NOT [DEFINED] VAR) message(FATAL_ERROR ...)` guards on an undefined var.
 */
export function requiredExternalVariables(files: readonly CMakeFile[]): readonly string[] {
  const parsed = files.map((file) => parseCalls(file.text));
  const defined = new Set<string>();
  const normalizedInPlace = new Set<string>();
  const pathUsed = new Set<string>();
  const subdirExternal = new Set<string>();
  const fatalMissing = new Set<string>();

  for (const calls of parsed) {
    for (const { name, words } of calls) {
      if (definingCommand.test(name) && words[0] && bareCmakeId.test(words[0])) {
        defined.add(words[0]);
      } else if (name === 'project' && words[0] && bareCmakeId.test(words[0])) {
        defined.add(`${words[0]}_SOURCE_DIR`);
        defined.add(`${words[0]}_BINARY_DIR`);
        defined.add(`${words[0]}_DIR`);
      } else if (
        (name === 'get_filename_component' ||
          name === 'get_target_property' ||
          name === 'get_property' ||
          name === 'find_package') &&
        words[0] &&
        bareCmakeId.test(words[0])
      ) {
        defined.add(words[0]);
        if (name === 'find_package') {
          defined.add(`${words[0]}_DIR`);
          defined.add(`${words[0]}_FOUND`);
          defined.add(`${words[0]}_INCLUDE_DIRS`);
          defined.add(`${words[0]}_LIBRARIES`);
        }
      } else if (name === 'file' && words.length >= 3) {
        const op = words[0]!.toUpperCase();
        if (op === 'TO_CMAKE_PATH' || op === 'TO_NATIVE_PATH') {
          const dest = stripQuotes(words[2]!);
          if (bareCmakeId.test(dest)) {
            if (words[1]!.includes(`\${${dest}}`)) normalizedInPlace.add(dest);
            else defined.add(dest);
          }
        } else if (
          (op === 'GLOB' || op === 'GLOB_RECURSE' || op === 'READ' || op === 'RELATIVE_PATH') &&
          bareCmakeId.test(words[1]!)
        ) {
          defined.add(words[1]!);
        }
      } else if ((name === 'string' || name === 'list' || name === 'math') && words.length >= 3) {
        for (const word of words.slice(1)) {
          if (bareCmakeId.test(word)) defined.add(word);
        }
      }
    }
  }

  for (const calls of parsed) {
    let params = new Set<string>();
    const guarded = new Map<string, number>();
    const ifStack: (readonly string[])[] = [];
    let pendingMissingFatal: string | null = null;

    for (const { name, words } of calls) {
      if (name === 'function' || name === 'macro') {
        params = new Set(words.slice(1).filter((w) => bareCmakeId.test(w)));
        continue;
      }
      if (name === 'endfunction' || name === 'endmacro') {
        params = new Set();
        continue;
      }
      if (name === 'if') {
        const added: string[] = [];
        const upper = words.map((w) => w.toUpperCase());
        if (upper.length === 2 && upper[0] === 'NOT' && bareCmakeId.test(words[1]!)) {
          pendingMissingFatal = words[1]!;
        } else if (
          upper.length === 3 &&
          upper[0] === 'NOT' &&
          upper[1] === 'DEFINED' &&
          bareCmakeId.test(words[2]!)
        ) {
          pendingMissingFatal = words[2]!;
        } else {
          pendingMissingFatal = null;
          for (const word of words) {
            const clean = stripQuotes(word);
            if (bareCmakeId.test(clean)) {
              added.push(clean);
              guarded.set(clean, (guarded.get(clean) ?? 0) + 1);
            }
          }
        }
        ifStack.push(added);
        continue;
      }
      if (name === 'elseif' || name === 'else') {
        pendingMissingFatal = null;
        continue;
      }
      if (name === 'endif') {
        pendingMissingFatal = null;
        for (const v of ifStack.pop() ?? []) {
          const next = (guarded.get(v) ?? 0) - 1;
          if (next <= 0) guarded.delete(v);
          else guarded.set(v, next);
        }
        continue;
      }
      if (
        pendingMissingFatal !== null &&
        name === 'message' &&
        words[0]?.toUpperCase() === 'FATAL_ERROR'
      ) {
        if (!params.has(pendingMissingFatal)) fatalMissing.add(pendingMissingFatal);
        pendingMissingFatal = null;
        continue;
      }
      if (name === 'add_subdirectory' && words.length >= 2) {
        const src = words[0]!;
        const second = stripQuotes(words[1]!);
        const ref = leadingVarRef.exec(src);
        if (ref && !subdirKeyword.test(second) && !params.has(ref[1]!) && !guarded.has(ref[1]!)) {
          subdirExternal.add(ref[1]!);
        }
      }
      if (
        name === 'add_subdirectory' ||
        name === 'include' ||
        name === 'include_directories' ||
        name === 'find_library' ||
        name === 'find_path' ||
        name === 'file'
      ) {
        for (const word of words) {
          for (const [, varName] of word.matchAll(anyVarRef)) {
            if (!params.has(varName!)) pathUsed.add(varName!);
          }
        }
      }
    }
  }

  const missing = new Set<string>();
  const isUndefinedExternal = (name: string) => !cmakeBuiltinVar.test(name) && !defined.has(name);
  for (const name of subdirExternal) if (isUndefinedExternal(name)) missing.add(name);
  for (const name of fatalMissing) if (isUndefinedExternal(name)) missing.add(name);
  for (const name of normalizedInPlace) {
    if (isUndefinedExternal(name) && pathUsed.has(name)) missing.add(name);
  }
  return [...missing].sort();
}
