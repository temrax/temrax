import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { dirname, join, relative, sep, toNamespacedPath } from 'node:path';
import { rootState } from './observe-root.ts';

// Where the CLI keeps what it owns. Every place derives from the user's home folder; no option,
// environment variable or repository file moves the key file.
export interface Places {
  // `<home>/.temrax`
  readonly root: string;
  // The only key file the CLI reads, in dotenv form, holding key names only. All projects share it.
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
  // Cached bare model lists per vendor and client, one owner-only file per source.
  readonly models: string;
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
    models: join(state, 'models'),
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

type Environment = Readonly<Record<string, string | undefined>>;

/** Runs a tool of the Windows system folder and gives its output. It gets no key of the shell. */
function windowsTool(environment: Environment, name: string, ...words: readonly string[]): string {
  const system = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (!system) throw new Error('system-root-unknown');
  return execFileSync(join(system, 'System32', name), words, {
    env: { SystemRoot: system },
    ...{ encoding: 'utf8', windowsHide: true, timeout: 15000 },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

// The user running the CLI, by name and security identifier, from the system's own tool.
function windowsUser(environment: Environment) {
  const answer = windowsTool(environment, 'whoami.exe', '/user', '/fo', 'csv', '/nh');
  const [, name = '', sid] = /(?:"([^"]*)",)?"(S-1-[0-9-]+)"\s*$/iu.exec(answer) ?? [];
  if (!sid) throw new Error('user-unknown');
  return { name, sid };
}

/** Gives a file or a folder on Windows an access list of its own with only the current user. */
function restrictToUser(
  path: string,
  kind: 'file' | 'folder',
  environment: Environment,
  { sid } = windowsUser(environment),
): void {
  const rights = kind === 'folder' ? '(OI)(CI)F' : 'F';
  windowsTool(environment, 'icacls.exe', path, '/inheritance:r', '/grant:r', `*${sid}:${rights}`);
}

// Creates a folder that only the current user can write. On Windows a folder the CLI creates gets
// an access list of its own with only the user (the supervisor refuses a job directory that others can
// write); an existing folder keeps its access list, and the supervisor checks it.
export function createPrivateFolder(
  path: string,
  platform: NodeJS.Platform,
  environment: Environment,
): void {
  // An elevated Windows process gives new folders to Administrators. Create missing parents
  // separately so that each new folder, including state, has the user as its owner.
  if (platform === 'win32') {
    const parent = dirname(path);
    if (parent !== path && !existsSync(parent)) createPrivateFolder(parent, platform, environment);
  }
  const created = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (created === undefined || platform !== 'win32') return;
  try {
    const user = windowsUser(environment);
    restrictToUser(created, 'folder', environment, user);
    windowsTool(environment, 'icacls.exe', created, '/setowner', `*${user.sid}`);
  } catch (error) {
    // Left there, a later call would take it for a folder with a list of its own. Only empty folders
    // go: another call may have stored something in it by now.
    try {
      for (let at = toNamespacedPath(path); at.length >= created.length; at = dirname(at))
        rmdirSync(at);
    } catch {
      // It stays with what it holds.
    }
    throw error;
  }
}

/** On macOS a list of further rights stands beside the mode, and new files inherit it. */
function dropAccessList(path: string, platform: NodeJS.Platform): void {
  if (platform === 'darwin') execFileSync('/bin/chmod', ['-N', path], { env: {}, stdio: 'ignore' });
}

/** Leaves a file that was created with the mode 0600 to the current user alone. */
export function restrictFile(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
): void {
  if (platform === 'win32') restrictToUser(file, 'file', environment);
  else dropAccessList(file, platform);
}

/**
 * Takes a folder that exists back for the current user alone, whoever got a right to it since the CLI
 * created it. A folder of somebody else cannot be taken, and then this throws.
 */
export function takeBack(
  folder: string,
  platform: NodeJS.Platform,
  environment: Environment,
): void {
  if (platform !== 'win32') {
    chmodSync(folder, 0o700);
    dropAccessList(folder, platform);
    return;
  }
  const user = windowsUser(environment);
  const { name, sid } = user;
  // An owner can grant rights again at any time.
  windowsTool(environment, 'icacls.exe', folder, '/setowner', `*${sid}`);
  // One line for each right. Rights that are right stay untouched: while they change, another call of
  // the CLI has none.
  const rights = windowsTool(environment, 'icacls.exe', folder)
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.includes(':('));
  if (rights.length === 1 && rights[0]!.endsWith(` ${name.toLowerCase()}:(oi)(ci)(f)`)) return;
  // Only a reset removes what was granted to others by name.
  windowsTool(environment, 'icacls.exe', folder, '/reset');
  restrictToUser(folder, 'folder', environment, user);
}

/**
 * Creates `folder`, which lies below the CLI's own root, one level at a time. A link or a file at any
 * level is refused before anything is made behind it.
 */
export function createOwnFolder(
  root: string,
  folder: string,
  platform: NodeJS.Platform,
  environment: Environment,
): void {
  let level = root;
  for (const name of ['', ...relative(root, folder).split(sep)]) {
    level = join(level, name);
    if (rootState(platform, level) === 'absent') createPrivateFolder(level, platform, environment);
    if (rootState(platform, level) !== 'folder') throw new Error('own-folder-refused');
  }
}
