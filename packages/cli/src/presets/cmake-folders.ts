// Which folders of a repository are CMake projects of their own. CTest runs the tests of one build
// only, so the tests of a project that no other one adds would be left out without a word.
import { posix } from 'node:path';
import type { PresetProject } from './types.ts';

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
  /^(?:option|cmake_dependent_option|find_path|find_file|find_library|find_program|foreach)$/u;
const setStopKeyword = /^(?:CACHE|PARENT_SCOPE|FORCE)$/iu;
const setAssignsValue = (words: readonly string[]): boolean => {
  for (const word of words.slice(1)) {
    if (setStopKeyword.test(word)) break;
    if (stripQuotes(word) !== '') return true;
  }
  return false;
};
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

// An unknown call or a file we cannot inspect may register tests. Keep CTest in that case.
const setupCalls = new Set(
  (
    'project cmake_minimum_required cmake_policy option set unset list string message return ' +
    'function endfunction macro endmacro foreach endforeach if elseif else endif ' +
    'add_library add_executable add_compile_definitions add_compile_options add_dependencies ' +
    'target_sources target_compile_options target_compile_definitions target_link_libraries ' +
    'target_include_directories target_compile_features get_property get_target_property ' +
    'set_property set_target_properties mark_as_advanced install export configure_file execute_process'
  ).split(' '),
);

// CTest loads directory test scripts at test time, regardless of their suffix.
// A computed property or scope can name the same hook.
function mayLoadTestScript({ name, words }: ParsedCall): boolean {
  if (name !== 'set_property') return false;
  const scope = stripQuotes(words[0] ?? '');
  if (bareCmakeId.test(scope) && scope !== 'DIRECTORY') return false;
  const index = words.findIndex((word) => stripQuotes(word) === 'PROPERTY');
  const property = index < 0 ? '' : stripQuotes(words[index + 1] ?? '');
  return !bareCmakeId.test(property) || /^TEST_INCLUDE_FILES?$/u.test(property);
}

/** In a mixed project, loading the CTest module alone is not a test registration. */
export function onlyCTestModule({ paths, read }: PresetProject): boolean {
  const files = paths.filter((path) => /(?:^|\/)CMakeLists\.txt$|\.cmake(?:\.in)?$/iu.test(path));
  const calls: ParsedCall[] = [];
  const known = new Set(setupCalls);
  for (const file of files) {
    const text = read(file);
    if (text === null) return false;
    for (const call of parseCalls(text)) {
      if (mayLoadTestScript(call)) return false;
      if (!file.endsWith('.cmake.in') && (call.name === 'macro' || call.name === 'function'))
        known.add(stripQuotes(call.words[0] ?? '').toLowerCase());
      // Installed package templates can include their generated exports. They are not
      // executed at setup. A registration written in a template still counts.
      if (!file.endsWith('.cmake.in') || /(?:add|discover)_g?tests?$/u.test(call.name))
        calls.push(call);
    }
  }
  let loaded = false;
  for (const { name, words } of calls) {
    const first = stripQuotes(words[0] ?? '');
    if (name === 'include') {
      if (first === 'CTest') loaded = true;
      else if (
        first !== 'GNUInstallDirs' &&
        !files.some((path) => path === first || posix.basename(path) === first + '.cmake')
      )
        return false;
    } else if (name === 'add_subdirectory') {
      if (
        !files.some(
          (path) =>
            path === first + '/CMakeLists.txt' || path.endsWith('/' + first + '/CMakeLists.txt'),
        )
      )
        return false;
    } else if (!known.has(name) || /(?:add|discover)_g?tests?$/u.test(name)) return false;
  }
  return loaded;
}

/** Unix Makefiles cannot configure a Swift project. The first argument is the project name. */
export function projectUsesSwift(text: string): boolean {
  const project = parseCalls(text).find(({ name }) => name === 'project');
  if (!project) return false;
  const args = project.words.slice(1).map(stripQuotes);
  const languages = args.indexOf('LANGUAGES');
  for (const arg of args.slice(languages + 1)) {
    if (/^(?:VERSION|DESCRIPTION|HOMEPAGE_URL|COMPAT_VERSION|SPDX_LICENSE)$/u.test(arg)) break;
    if (arg.split(';').includes('Swift')) return true;
  }
  return false;
}

/**
 * External path variables that a CMake project unconditionally expects from a caller (for example
 * `-DFOO_DIR=...` prepared by Gradle or another outer build) and never defines itself. Only scans
 * `CMakeLists.txt` and files unconditionally reached via `include(...)` or `add_subdirectory(...)`
 * (and helper functions called unconditionally at top level) so optional backends such as
 * `if(GGML_SYCL) add_subdirectory(...)` never trigger false refusals.
 */
export function requiredExternalVariables(files: readonly CMakeFile[]): readonly string[] {
  const parsed = files.map((file) => ({ path: file.path, calls: parseCalls(file.text) }));
  const defined = new Set<string>();
  const functions = new Map<
    string,
    { readonly params: ReadonlySet<string>; readonly calls: readonly ParsedCall[] }
  >();

  for (const { calls } of parsed) {
    let fnName: string | null = null;
    let fnParams = new Set<string>();
    let fnCalls: ParsedCall[] = [];
    for (const call of calls) {
      const { name, words } = call;
      if (name === 'function' || name === 'macro') {
        fnName = words[0]?.toLowerCase() ?? null;
        fnParams = new Set(words.slice(1).filter((w) => bareCmakeId.test(w)));
        fnCalls = [];
      } else if (name === 'endfunction' || name === 'endmacro') {
        if (fnName) functions.set(fnName, { params: fnParams, calls: fnCalls });
        fnName = null;
      } else if (fnName !== null) {
        fnCalls.push(call);
      }
      if (name === 'set' && words[0] && bareCmakeId.test(words[0])) {
        if (setAssignsValue(words)) defined.add(words[0]);
      } else if (definingCommand.test(name) && words[0] && bareCmakeId.test(words[0])) {
        defined.add(words[0]);
      } else if (name === 'project' && words[0] && bareCmakeId.test(words[0])) {
        defined.add(`${words[0]}_SOURCE_DIR`);
        defined.add(`${words[0]}_BINARY_DIR`);
        defined.add(`${words[0]}_DIR`);
      } else if (
        (name === 'get_filename_component' ||
          name === 'get_target_property' ||
          name === 'get_property' ||
          name === 'find_package' ||
          name === 'fetchcontent_declare' ||
          name === 'fetchcontent_getproperties') &&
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
          if (bareCmakeId.test(dest) && !words[1]!.includes(`\${${dest}}`)) defined.add(dest);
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

  const byPath = new Map<string, number>();
  const cmakeByBase = new Map<string, number[]>();
  for (const [index, { path }] of parsed.entries()) {
    byPath.set(path, index);
    if (path.toLowerCase().endsWith('.cmake')) {
      const key = posix.basename(path).toLowerCase();
      const list = cmakeByBase.get(key);
      if (list) list.push(index);
      else cmakeByBase.set(key, [index]);
    }
  }
  const rootIndex = byPath.get('CMakeLists.txt');
  const queue: number[] = rootIndex !== undefined ? [rootIndex] : parsed.map((_, i) => i);
  const visited = new Set<number>(queue);
  const calledFns = new Set<string>();
  const normalizedInPlace = new Set<string>();
  const pathUsed = new Set<string>();
  const subdirExternal = new Set<string>();
  const fatalMissing = new Set<string>();

  const scanCalls = (
    calls: readonly ParsedCall[],
    filePath: string | null,
    params: ReadonlySet<string>,
    inFunction: boolean,
  ) => {
    let skipFn = false;
    let ifDepth = 0;
    let pendingMissingFatal: string | null = null;

    for (const { name, words } of calls) {
      if (!inFunction) {
        if (name === 'function' || name === 'macro') {
          skipFn = true;
          continue;
        }
        if (name === 'endfunction' || name === 'endmacro') {
          skipFn = false;
          continue;
        }
        if (skipFn) continue;
      }
      if (name === 'if') {
        ifDepth += 1;
        if (!inFunction && ifDepth === 1) {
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
          }
        } else {
          pendingMissingFatal = null;
        }
        continue;
      }
      if (name === 'elseif' || name === 'else') {
        pendingMissingFatal = null;
        continue;
      }
      if (name === 'endif') {
        pendingMissingFatal = null;
        if (ifDepth > 0) ifDepth -= 1;
        continue;
      }
      if (
        !inFunction &&
        ifDepth === 1 &&
        pendingMissingFatal !== null &&
        name === 'message' &&
        words[0]?.toUpperCase() === 'FATAL_ERROR'
      ) {
        if (!params.has(pendingMissingFatal)) fatalMissing.add(pendingMissingFatal);
        pendingMissingFatal = null;
        continue;
      }
      if (ifDepth !== 0) continue;

      if (name === 'unset' && words[0] && bareCmakeId.test(words[0]) && !params.has(words[0])) {
        defined.delete(words[0]);
        continue;
      }
      if (name === 'set' && words[0] && bareCmakeId.test(words[0]) && !params.has(words[0])) {
        if (setAssignsValue(words)) defined.add(words[0]);
        else if (words.length === 1) defined.delete(words[0]);
      }

      if (name === 'file' && words.length >= 3) {
        const op = words[0]!.toUpperCase();
        if (op === 'TO_CMAKE_PATH' || op === 'TO_NATIVE_PATH') {
          const dest = stripQuotes(words[2]!);
          if (bareCmakeId.test(dest) && words[1]!.includes(`\${${dest}}`) && !params.has(dest)) {
            normalizedInPlace.add(dest);
          }
        }
      }
      if (name === 'add_subdirectory' && words.length >= 1) {
        const src = stripQuotes(words[0]!);
        const ref = leadingVarRef.exec(words[0]!);
        if (words.length >= 2) {
          const second = stripQuotes(words[1]!);
          if (ref && !subdirKeyword.test(second) && !params.has(ref[1]!)) {
            subdirExternal.add(ref[1]!);
          }
        }
        if (filePath !== null && !src.includes('$')) {
          const child = posix.join(posix.dirname(filePath), src, 'CMakeLists.txt');
          const idx = byPath.get(child);
          if (idx !== undefined && !visited.has(idx)) {
            visited.add(idx);
            queue.push(idx);
          }
        }
      } else if (name === 'include' && words.length >= 1) {
        const raw = stripQuotes(words[0]!).trim();
        const tail = raw.split(/[\\/]/u).at(-1) ?? '';
        if (tail !== '' && !tail.includes('$')) {
          const lower = tail.toLowerCase();
          const key = lower.endsWith('.cmake') ? lower : `${lower}.cmake`;
          for (const idx of cmakeByBase.get(key) ?? []) {
            if (!visited.has(idx)) {
              visited.add(idx);
              queue.push(idx);
            }
          }
        }
      } else if (!inFunction && functions.has(name) && !calledFns.has(name)) {
        calledFns.add(name);
        const fn = functions.get(name)!;
        scanCalls(fn.calls, null, fn.params, true);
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
  };

  for (let head = 0; head < queue.length; head += 1) {
    const { path, calls } = parsed[queue[head]!]!;
    scanCalls(calls, path, new Set(), false);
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
