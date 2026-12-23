// The patterns of `reports` (`docs/design/test-commands.md`, "Reports"). `*` stands for part of a
// name, `**` for any folders and a leading `{module}` for the folder a report belongs to.
import type { ReportPlace } from '@temrax/schema/config';

export const RUN_FOLDER = '{reports}/';
export const MODULE = '{module}/';

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&');

function source(pattern: string): string {
  return pattern
    .split('/')
    .map((segment, index, all) =>
      segment === '**'
        ? '(?:[^/]+/)*'
        : segment.split('*').map(literal).join('[^/]*') + (index < all.length - 1 ? '/' : ''),
    )
    .join('');
}

const compiled = new Map<string, RegExp>();

/**
 * The folder a path belongs to when it matches: `.` for the project folder itself and for a
 * pattern without `{module}`. `null` when the path does not match.
 */
export function moduleOf(pattern: string, path: string): string | null {
  let expression = compiled.get(pattern);
  if (!expression) {
    // The shortest folder wins where a pattern could split a path in two ways.
    const text = pattern.startsWith(MODULE)
      ? `((?:[^/]+/)*?)${source(pattern.slice(MODULE.length))}`
      : `()${source(pattern)}`;
    expression = new RegExp(`^${text}$`, 'u');
    compiled.set(pattern, expression);
  }
  const folder = expression.exec(path)?.[1];
  return folder === undefined ? null : folder === '' ? '.' : folder.slice(0, -1);
}

/** Whether an entry such as `!legacy` takes the folder out: the folder itself or one above it. */
function takesOut(entry: string, folder: string): boolean {
  const named = entry.slice(1);
  if (named === '.') return folder === '.';
  const segments = folder.split('/');
  return segments.some((_, end) => moduleOf(named, segments.slice(0, end + 1).join('/')) !== null);
}

/** The folders that must have a report: those of the tracked files `modules` names. */
export function requiredModules(place: ReportPlace, tracked: readonly string[]): string[] {
  const entries = place.modules ?? [];
  const wanted = entries.filter((entry) => !entry.startsWith('!'));
  const without = entries.filter((entry) => entry.startsWith('!'));
  const folders = new Set<string>();
  for (const path of tracked)
    for (const pattern of wanted) {
      const folder = moduleOf(pattern, path);
      if (folder !== null) folders.add(folder);
    }
  return [...folders].filter((folder) => !without.some((entry) => takesOut(entry, folder))).sort();
}

/** The paths of `all` below the folder `cwd`, relative to it. */
export function below(cwd: string, all: readonly string[]): string[] {
  if (cwd === '.') return [...all];
  const prefix = `${cwd}/`;
  return all.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
}
