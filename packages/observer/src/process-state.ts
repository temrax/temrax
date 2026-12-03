// Process state: fingerprints of the files that make a project's process (rules, roles, model
// choice, prices) at a commit, from Git's own object ids, so a report can say which process a
// delivery ran under and which deliveries changed it. The groups and their paths are settings.
import { createHash } from 'node:crypto';
import { treeFiles } from './local-git.ts';
import { readList } from './read-list.ts';

/** A group name and the repository paths it covers: a file, or a folder with everything below. */
export type ProcessGroups = Readonly<Record<string, readonly string[]>>;

export interface ProcessState {
  readonly commit: string;
  /** Per group: SHA-256 over its files' paths and object ids, or `null` when it has no file. */
  readonly groups: Readonly<Record<string, string | null>>;
}

const GROUP_NAME = /^[a-z][a-z0-9-]{0,31}$/u;
const PATH = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]{1,240}(?<!\/)$/u;
const ENTRY = /^[0-7]{6} (blob|tree|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t(.+)$/su;

/** Checks process groups: names are short lowercase words, paths repository-relative. */
export function checkProcessGroups(groups: unknown): ProcessGroups {
  if (typeof groups !== 'object' || groups === null || Array.isArray(groups))
    throw new TypeError('process groups must be an object');
  const entries = Object.entries(groups);
  if (entries.length === 0 || entries.length > 16)
    throw new TypeError('process groups must name 1 to 16 groups');
  for (const [name, paths] of entries) {
    if (!GROUP_NAME.test(name))
      throw new TypeError(`process group name not allowed: ${JSON.stringify(name)}`);
    const list = readList(
      paths,
      (path: unknown): path is string => typeof path === 'string' && PATH.test(path),
      `process group ${name}`,
    );
    if (list.length === 0 || list.length > 64)
      throw new TypeError(`process group ${name} must list 1 to 64 paths`);
  }
  return Object.freeze(
    Object.fromEntries(entries.map(([name, paths]) => [name, Object.freeze([...paths])])),
  );
}

const covers = (prefix: string, path: string) => path === prefix || path.startsWith(`${prefix}/`);

/**
 * Fingerprints the groups at a commit: every file of the commit's tree that a group's paths cover,
 * sorted by path, as `path NUL object id LF`, hashed with SHA-256. Git's object ids already name
 * the content, so no file is read. A submodule entry counts with its commit id.
 */
export async function readProcessState(
  repository: string,
  commit: string,
  groups: ProcessGroups,
): Promise<ProcessState> {
  const checked = checkProcessGroups(groups);
  const files: { readonly path: string; readonly id: string }[] = [];
  for (const entry of (await treeFiles(repository, commit)).split('\0')) {
    if (entry === '') continue;
    const match = ENTRY.exec(entry);
    if (match === null) throw new TypeError('unexpected tree entry');
    files.push({ path: match[3]!, id: match[2]! });
  }
  const fingerprints: Record<string, string | null> = {};
  for (const [name, paths] of Object.entries(checked)) {
    const own = files
      .filter((file) => paths.some((prefix) => covers(prefix, file.path)))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    fingerprints[name] =
      own.length === 0
        ? null
        : createHash('sha256')
            .update(own.map((file) => `${file.path}\0${file.id}\n`).join(''))
            .digest('hex');
  }
  return Object.freeze({ commit, groups: Object.freeze(fingerprints) });
}

/** The groups whose fingerprint differs between two states of the same groups. */
export function changedGroups(before: ProcessState, after: ProcessState): readonly string[] {
  const names = Object.keys(after.groups);
  if (
    names.length !== Object.keys(before.groups).length ||
    !names.every((name) => Object.hasOwn(before.groups, name))
  )
    throw new TypeError('process states of different groups');
  return names.filter((name) => before.groups[name] !== after.groups[name]);
}
