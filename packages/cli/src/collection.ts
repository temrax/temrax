// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from './host.ts';
import { insideCheckout } from './observe-root.ts';
import { cliBaseEnvironment } from './providers.ts';

// The host can name one store for the project it works for. This project keeps its own place, as it
// does when somebody types `temrax observe` in its folder.
const HOST_STORE = new RegExp(`^${observationVariablePrefix}(?:REPOSITORY|[A-Z0-9_]+_ROOT)$`, 'iu');
const OBSERVATION = new RegExp(`^${observationVariablePrefix}`, 'iu');
// What Git, SSH and the GitHub CLI need for the user's sign-in and the way to the network. No other
// variable passes: some make a program load code, such as `NODE_OPTIONS` or `LD_PRELOAD`.
const CONNECTION = new Set([
  ...['HOME', 'APPDATA', 'GH_CONFIG_DIR', 'GH_TOKEN', 'GITHUB_TOKEN'],
  ...['SSH_AUTH_SOCK', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'],
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'],
  ...['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'],
]);

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the programs that served this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  readonly git: string;
  readonly gh: string;
}

const realPath = (path: string) => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

// The keyring of the GitHub CLI. An address of another kind can name a program to start.
const BUS = /^unix:(?:path|abstract)=[^;]+$/u;

/** The checkout, and the main folder of the project when the checkout is a linked worktree. */
function projectFolders(checkout: string): readonly string[] {
  const folder = realPath(checkout);
  try {
    const [, link] = /^gitdir: (.+)$/mu.exec(readFileSync(join(folder, '.git'), 'utf8')) ?? [];
    return link ? [folder, realPath(resolve(folder, link, '..', '..', '..'))] : [folder];
  } catch {
    // The `.git` of a main folder is a folder.
    return [folder];
  }
}

const isInside = (folder: string, path: string) => {
  const way = relative(folder, path);
  return !(way === '..' || way.startsWith(`..${sep}`) || isAbsolute(way));
};

// The inherited variables that name a folder or a file. A home or a configuration inside the project
// would name programs of its own, and a relative one leads there, since Git runs in the project. The
// socket of the SSH agent is none of them: it starts no program and holds no setting.
const PLACE = new RegExp(
  `^(?:${[
    ...['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_[A-Z_]+', 'GH_CONFIG_DIR'],
    ...['TEMP', 'TMP', 'TMPDIR', 'SHELL', 'ComSpec', 'SystemRoot', 'windir'],
    ...['ProgramData', 'ProgramFiles'],
    ...['SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'],
  ].join('|')})$`,
  'iu',
);

// The search path without any folder of a project, such as the `node_modules/.bin` that `npx` puts
// first. The Git that served the delivery comes first.
function searchPath(path: string, git: string): string {
  const trusted = path.split(delimiter).flatMap((entry) => {
    try {
      const folder = isAbsolute(entry) ? realpathSync.native(entry) : null;
      return folder === null || insideCheckout(folder) ? [] : [folder];
    } catch {
      return [];
    }
  });
  return [dirname(git), ...trusted].join(delimiter);
}

/** What the collection inherits: no store of another project, and no program of this one. */
function backgroundEnvironment({ platform, environment }: Host, checkout: string, git: string) {
  const base = cliBaseEnvironment(platform, environment);
  const passes = (name: string) =>
    CONNECTION.has(name.toUpperCase()) || (OBSERVATION.test(name) && !HOST_STORE.test(name));
  const project = projectFolders(checkout);
  // The path as it was checked is the one that is handed on. Windows also takes one without a drive,
  // which means another folder wherever the program runs.
  const outside = (path: string | undefined) => {
    if (path === undefined || !isAbsolute(path)) return null;
    const real = realPath(path);
    return project.some((folder) => isInside(folder, real)) ? null : real;
  };
  const inherited: Record<string, string | undefined> = {
    ...base,
    ...Object.fromEntries(Object.entries(environment).filter(([name]) => passes(name))),
  };
  // Git on Windows takes both together for the home when `HOME` is not there and the folder is.
  const { HOMEDRIVE = '', HOMEPATH = '', ...others } = inherited;
  if (HOMEPATH !== '' && existsSync(HOMEDRIVE + HOMEPATH)) others.HOME ??= HOMEDRIVE + HOMEPATH;
  return {
    ...Object.fromEntries(
      Object.entries(others).flatMap(([name, value]) => {
        const passed = PLACE.test(name) ? outside(value) : value;
        if (passed == null || (name === 'DBUS_SESSION_BUS_ADDRESS' && !BUS.test(passed))) return [];
        return [[name, passed]];
      }),
    ),
    PATH: searchPath(base.PATH ?? '', git),
    // Windows would look for a program in the working folder first.
    NoDefaultCurrentDirectoryInExePath: '1',
  };
}

/**
 * Starts `temrax observe` for a checkout in the background. It fetches the landing and asks GitHub
 * for the times of this one pull request. It never throws.
 */
export function startCollection(host: Host, delivered: Delivered): void {
  try {
    const { checkout, name, pullRequest, git, gh } = delivered;
    const github = ['--github-repository', name, '--github-pull-request', String(pullRequest)];
    host.background?.(
      ['observe', '--repository', checkout, '--fetch', ...github, '--git', git, '--gh', gh],
      backgroundEnvironment(host, checkout, git),
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
