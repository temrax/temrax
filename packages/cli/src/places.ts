import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { rootState } from './observe-root.ts';

// Where the CLI keeps what it owns. Every place derives from the user's home folder; no option,
// environment variable or repository file moves the key file.
export interface Places {
  // `<home>/.temrax`
  readonly root: string;
  // The only key file the CLI reads, in dotenv form, holding configured key names only.
  readonly keyFile: string;
  // The CLI's persistent state: the supervisor's job directories, fresh review checkouts and the
  // slot state of `temrax slot` (below `execution`).
  readonly state: string;
  // Every router result with its job record, one folder per job, for `temrax observe`.
  readonly routerResults: string;
  // Which client session worked on which commit, for `temrax observe`. One folder for all projects,
  // so a session that serves several is divided between them.
  readonly sessionMarks: string;
  // The remembered qualifications of the `strict` read confinement, one file per key.
  readonly qualifications: string;
  // The supervisor's job directory of the Git reader (`slots` in its path names no slot).
  readonly gitJobDirectory: string;
  // The one job directory of the supervisor every native CLI reviewer shares, whatever its billing.
  readonly nativeJobDirectory: string;
  // The parent of the fresh checkout of each CLI attempt and of the profile probe's folders.
  readonly checkouts: string;
}

export const KEY_FILE_NAME = 'keys.env';

export function placesOf(home: string): Places {
  const root = join(home, '.temrax');
  const state = join(root, 'state');
  return {
    root,
    keyFile: join(root, KEY_FILE_NAME),
    state,
    gitJobDirectory: join(state, 'slots', 'git'),
    nativeJobDirectory: join(state, 'slots', 'native'),
    checkouts: join(state, 'checkouts'),
    routerResults: join(state, 'router', 'results'),
    sessionMarks: join(state, 'session-marks'),
    qualifications: join(state, 'qualifications'),
  };
}

/** The home folder by its real name, so the CLI's own folders below it are reached without a link. */
export function realHome(home: string): string {
  try {
    return realpathSync.native(home);
  } catch {
    return home;
  }
}

// The security identifier of the user running the CLI, from the system's own tool.
function windowsUser(environment: Readonly<Record<string, string | undefined>>): string {
  const system = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (!system) throw new Error('system-root-unknown');
  const answer = execFileSync(
    join(system, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    { encoding: 'utf8', windowsHide: true, timeout: 15000 },
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/iu.exec(answer)?.[1];
  if (!sid) throw new Error('user-unknown');
  return sid;
}

// Creates a folder that only the current user can write. On Windows a folder the CLI creates gets
// an access list of its own with only the user (the supervisor refuses a job directory that others can
// write); an existing folder keeps its access list, and the supervisor checks it.
export function createPrivateFolder(
  path: string,
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  const created = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (created === undefined || platform !== 'win32') return;
  const system = environment.SystemRoot ?? environment.SYSTEMROOT;
  execFileSync(
    join(system!, 'System32', 'icacls.exe'),
    [created, '/inheritance:r', '/grant:r', `*${windowsUser(environment)}:(OI)(CI)F`],
    { stdio: 'ignore', windowsHide: true, timeout: 15000 },
  );
}

/**
 * Creates `folder`, which lies below the CLI's own root, one level at a time. A link or a file at any
 * level is refused before anything is made behind it.
 */
export function createOwnFolder(
  root: string,
  folder: string,
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  let level = root;
  for (const name of ['', ...relative(root, folder).split(sep)]) {
    level = join(level, name);
    if (rootState(platform, level) === 'absent') createPrivateFolder(level, platform, environment);
    if (rootState(platform, level) !== 'folder') throw new Error('own-folder-refused');
  }
}
