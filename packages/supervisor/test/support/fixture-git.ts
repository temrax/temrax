// What the fixtures of many tests ask Git, for fewer process starts: on Windows each costs 20 to
// 40 ms, and a fixture commits several times. The product under test never uses this.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Environment for the Git commands of a fixture: a commit or merge starts no maintenance of its own,
 * which costs a further process and could still hold a lock when the test begins.
 */
export const withoutMaintenance = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'maintenance.auto',
  GIT_CONFIG_VALUE_0: 'false',
} as const;

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
// Only the line end goes: a branch may end in a space of another kind.
const line = (file: string) => readFileSync(file, 'utf8').replace(/\r?\n$/u, '');

function headIn(folder: string): string | null {
  const entry = join(folder, '.git');
  // A linked worktree names its Git folder in a file, and that one names the shared folder.
  const own = statSync(entry).isDirectory()
    ? entry
    : resolve(folder, line(entry).replace(/^gitdir: /u, ''));
  const shared = own === entry ? own : resolve(own, line(join(own, 'commondir')));
  // A HEAD that is a link and a folder without objects are left to Git.
  if (!lstatSync(join(own, 'HEAD')).isFile() || !statSync(join(shared, 'objects')).isDirectory())
    return null;
  const head = line(join(own, 'HEAD'));
  if (commitId.test(head)) return head;
  const branch = /^ref: (refs\/heads\/.+)$/u.exec(head)?.[1];
  if (branch === undefined) return null;
  const commit = line(join(shared, ...branch.split('/')));
  return commitId.test(commit) ? commit : null;
}

/**
 * The answer to `git rev-parse HEAD` in the top folder of a fixture, read from the files that Git has
 * just written, or `null` when they do not say it plainly (a packed ref, a bare or broken
 * repository, another folder) or the environment names another repository. Git answers then. `null`
 * for any other command.
 */
export function plainHead(folder: string, args: readonly string[]): string | null {
  if (args.length !== 2 || args[0] !== 'rev-parse' || args[1] !== 'HEAD') return null;
  if (Object.keys(process.env).some((name) => /^GIT_(?:COMMON_)?DIR$/iu.test(name))) return null;
  try {
    return headIn(folder);
  } catch {
    return null;
  }
}
