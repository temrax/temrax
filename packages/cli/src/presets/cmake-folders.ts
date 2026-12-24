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
