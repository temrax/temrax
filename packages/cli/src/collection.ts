// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { whileChanging } from '@temrax/core';
import { gitEnvironment, gitSettings, refTips, untrustedConfigurationKeys } from '@temrax/verify';
import { buildBatchSshCommand, pushTransportEnvironment, type PushOrigin } from './git-push.ts';
import type { Host } from './host.ts';
import { rememberDefaultBranch } from './observe-root.ts';

export { rememberDefaultBranch };

/** Where Windows itself stands. No variable is asked for it. */
const WINDOWS = 'C:\\Windows';

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the programs that served this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  /** Bound remote-tracking ref of the default branch (e.g. `refs/remotes/origin/develop`). */
  readonly main?: string;
  readonly git: string;
  readonly gh: string;
}

// All that is taken over: the sign-in of the GitHub CLI, when a variable holds it, and the way to the
// network. None of them names a program, a folder or a configuration.
const TAKEN = /^(?:(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN|(?:HTTPS?|ALL|NO)_PROXY)$/iu;

/**
 * The environment of the background run is made here and not inherited, because there is no end of the
 * variables that make a program load code or read a configuration, and nobody watches this run. It is
 * no wall against the user's own shell, from which the delivery itself takes its environment.
 * What a program needs comes from the operating system. Windows itself puts back some of what is
 * missing, and Node hands `NODE_V8_COVERAGE` to every child, so those stand here as well.
 *
 * `null`: the run cannot start from here. The home of this delivery is not the one of the user's
 * account, so its marks and records would not be found there, or Windows is not at its usual place.
 */
export function backgroundEnvironment(
  { platform, environment, home }: Pick<Host, 'platform' | 'environment' | 'home'>,
  git: string,
): Readonly<Record<string, string>> | null {
  const { homedir: account, uid } = userInfo();
  if (realpathSync.native(home) !== realpathSync.native(account)) return null;
  const taken = Object.fromEntries(
    Object.entries(environment).filter(([name]) => TAKEN.test(name)),
  );
  const common = { ...taken, HOME: account, LC_ALL: 'C', NODE_V8_COVERAGE: '' } as Record<
    string,
    string
  >;
  if (platform === 'win32') {
    const system = join(WINDOWS, 'System32');
    if (!existsSync(system)) return null;
    const [local, roaming] = ['Local', 'Roaming'].map((name) => join(account, 'AppData', name));
    const temporary = join(local!, 'Temp');
    return {
      ...common,
      ...{ USERPROFILE: account, HOMEDRIVE: '', HOMEPATH: '' },
      ...{ LOCALAPPDATA: local!, APPDATA: roaming!, TEMP: temporary, TMP: temporary },
      ...{ SystemRoot: WINDOWS, windir: WINDOWS, SystemDrive: WINDOWS.slice(0, 2) },
      // Windows would look for a program in the working folder first.
      ...{ PATHEXT: '.COM;.EXE', NoDefaultCurrentDirectoryInExePath: '1' },
      PATH: [dirname(git), system, WINDOWS].join(delimiter),
      GH_CONFIG_DIR: join(roaming!, 'GitHub CLI'),
    };
  }
  // The keyring of the GitHub CLI on Linux.
  const bus = `/run/user/${uid}/bus`;
  return {
    ...common,
    ...(existsSync(bus) ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` } : {}),
    TMPDIR: '/tmp',
    PATH: [dirname(git), '/usr/bin', '/bin'].join(delimiter),
    GH_CONFIG_DIR: join(account, '.config', 'gh'),
  };
}

/**
 * Starts `temrax observe` for a checkout in the background. It fetches the landing and asks GitHub
 * for the times of this one pull request. It never throws.
 */
export function startCollection(host: Host, delivered: Delivered): void {
  try {
    const { checkout, name, pullRequest, main, git, gh } = delivered;
    if (main !== undefined) rememberDefaultBranch(host, checkout, main);
    const github = ['--github-repository', name, '--github-pull-request', String(pullRequest)];
    const environment = backgroundEnvironment(host, git);
    if (environment === null) return;
    host.background?.(
      [
        'observe',
        '--repository',
        checkout,
        '--fetch',
        ...(main === undefined ? [] : ['--main', main]),
        ...github,
        '--git',
        git,
        '--gh',
        gh,
      ],
      { ...environment, TEMRAX_BACKGROUND_OBSERVE: '1' },
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}

// After a delivery the landing is known on GitHub only. The background collection asks once, as
// `git fetch` would, so the outcome is there without another command.
const REMOTE_MAIN = /^refs\/remotes\/origin\/([A-Za-z0-9._/-]{1,255})$/u;
/** Together with the questions to GitHub (`observe-github.ts`) the network gets less than a minute. */
export const FETCH_TIMEOUT_MS = 35_000;
/** Bounded wait for the OS kill helper and child exit once a fetch times out. */
const STOP_GRACE_MS = 5_000;
// A hooks folder that never exists: its parent is this module's own file.
const noHooksPath = join(fileURLToPath(import.meta.url), 'no-hooks');
// Nobody is there to answer a question. The user's own configuration can name programs, and none of it
// is needed: the GitHub CLI signs in.
const ALONE = {
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  GCM_INTERACTIVE: 'never',
  ...(process.platform === 'win32' ? { SystemRoot: WINDOWS } : {}),
};
// Git's helper for the network gives up by itself when nobody is left to end it.
const SETTINGS = [
  ...['http.lowSpeedLimit=1', 'http.lowSpeedTime=30'],
  // The sign-in is the GitHub CLI's alone.
  'http.extraHeader=',
  // Some versions would set `origin/HEAD`, and a bundle brings refs of its own.
  ...['remote.origin.followRemoteHEAD=never', 'fetch.bundleURI='],
  ...[`core.hooksPath=${noHooksPath}`, 'core.fsmonitor=false'],
  // Windows keeps the certificates that the GitHub CLI trusts as well, those of a company included.
  ...(process.platform === 'win32' ? ['http.sslBackend=schannel'] : []),
  // SSH would start what its own configuration names.
  'protocol.allow=never',
];
// One branch and nothing beside it: no tag, no submodule, no mapping or clean-up that the user
// configured for a fetch, no other file of Git.
const ONE_BRANCH = [
  ...[
    '--quiet',
    '--refmap=',
    '--no-tags',
    '--no-prune',
    '--no-prune-tags',
    '--no-write-fetch-head',
  ],
  ...['--no-recurse-submodules', '--no-auto-maintenance', '--no-write-commit-graph'],
  // For a folder on this computer the section of a remote can name another program.
  '--upload-pack=git-upload-pack',
];

/** The remote to ask, and the settings that lead there. */
function source(github: string | null, host: string) {
  const over = (ways: readonly string[]) => ways.map((way) => `protocol.${way}.allow=always`);
  if (github === null) return { remote: 'origin', settings: over(['https', 'http', 'file']) };
  // A section of `.git/config` with the address as its name would lead elsewhere. Nobody knows this name.
  const remote = `collection-${randomUUID()}`;
  const address = `remote.${remote}.url=https://${host}/${github}.git`;
  return { remote, settings: [...over(['https']), address] };
}

// No helper that the user or the project configured starts, since each may ask or write as it likes.
// The GitHub CLI that served the delivery answers with the sign-in it holds and never asks.
const signIn = (gh: string | undefined) => [
  ...['-c', 'credential.helper='],
  ...(gh === undefined
    ? []
    : ['-c', `credential.helper=!'${gh.replaceAll("'", "'\\''")}' auth git-credential`]),
];

/** Ends Git with every program it started: its helper for the network would outlive it. */
function stop(pid: number, done: (error: Error | null) => void) {
  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T', '/F'];
    const options = { windowsHide: true, timeout: STOP_GRACE_MS, env: { SystemRoot: WINDOWS } };
    const killer = execFile(join(WINDOWS, 'System32', 'taskkill.exe'), args, options, (error) =>
      done(error),
    );
    killer.unref();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It ended in this very moment.
  }
  done(null);
}

interface Programs {
  readonly git: string;
  readonly gh: string | undefined;
  readonly timeoutMs?: number;
}

/**
 * Brings the remote-tracking branch up to date and changes nothing else. A failure leaves the
 * collection as it is. `github` is the project's `owner/name` there: it is read over HTTPS, also when
 * its origin has an SSH address.
 *
 * `deliver` refused a checkout whose own configuration can name a program. The tests of the project ran
 * since, and they can write that file, so it is read once more, as before each fetch of the published
 * records. With such a setting nothing is fetched, and neither when `main` stands for another ref.
 */
export async function fetchMain(
  repository: string,
  main: string,
  programs: Programs,
  github: string | null,
  host: string,
): Promise<boolean> {
  const project = { repository, git: programs.git };
  try {
    if ((await untrustedConfigurationKeys(project)).length > 0) return false;
    // Git would move the branch that a symbolic ref names.
    if ((await refTips(project, [main])).some((tip) => tip.split('\0')[2] !== '')) return false;
  } catch {
    return false;
  }
  return fetchBranch(repository, main, programs, github, host);
}

/** Reads the single `remote.origin.url` of `repository` without following repo config includes. */
export function readSingleOriginUrl(repository: string, git: string): string | null {
  try {
    const raw = execFileSync(
      git,
      [...gitSettings, 'config', '--no-includes', '--null', '--get-all', 'remote.origin.url'],
      {
        cwd: repository,
        env: gitEnvironment(),
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
      },
    );
    const match = /^([^\0\r\n]+)\0$/u.exec(raw);
    return match ? match[1]! : null;
  } catch {
    return null;
  }
}

function readUserGlobalSshCommand(
  git: string,
  env: NodeJS.ProcessEnv,
  userEnvironment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const [key, value] of Object.entries(userEnvironment)) {
    if (key.toUpperCase() === 'GIT_SSH_COMMAND' && value?.trim()) return value.trim();
  }
  const neutralCwd = dirname(noHooksPath);
  for (const scope of ['--global', '--system'] as const) {
    try {
      const out = execFileSync(
        git,
        ['-c', 'core.fsmonitor=false', 'config', '--includes', scope, '--get', 'core.sshCommand'],
        {
          cwd: neutralCwd,
          env,
          windowsHide: true,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5_000,
        },
      ).trim();
      if (out) return out;
    } catch {
      // Unset or unreadable scope.
    }
  }
  return undefined;
}

/**
 * Fetches one remote-tracking branch from a non-GitHub HTTPS or SSH host non-interactively,
 * preserving user-level credential helpers, CA settings, and `~/.ssh/config` while keeping
 * checkout hooks, repo config, and interactive prompts disabled. Never throws.
 */
export async function fetchGitHostMain(
  host: Pick<Host, 'environment' | 'gitPush'>,
  repository: string,
  main: string,
  git: string,
  origin: PushOrigin,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<boolean> {
  const branch = REMOTE_MAIN.exec(main)?.[1];
  if (branch === undefined) return false;
  const project = { repository, git };
  try {
    if ((await untrustedConfigurationKeys(project)).length > 0) return false;
    if ((await refTips(project, [main])).some((tip) => tip.split('\0')[2] !== '')) return false;
  } catch {
    return false;
  }
  const env = pushTransportEnvironment(host.environment, origin.protocol);
  if (process.platform === 'win32' && !env.SystemRoot) env.SystemRoot = WINDOWS;
  const sshCommand =
    origin.protocol === 'ssh'
      ? buildBatchSshCommand(readUserGlobalSshCommand(git, env, host.environment))
      : null;
  const remote = `collection-${randomUUID()}`;
  const settings = [
    'http.lowSpeedLimit=1',
    'http.lowSpeedTime=30',
    'remote.origin.followRemoteHEAD=never',
    'fetch.bundleURI=',
    `core.hooksPath=${noHooksPath}`,
    'core.fsmonitor=false',
    'core.commitGraph=false',
    'core.askPass=',
    'credential.interactive=never',
    'protocol.allow=never',
    `protocol.${origin.protocol}.allow=always`,
    ...(sshCommand !== null
      ? [
          `core.sshCommand=${sshCommand}`,
          ...(sshCommand === 'ssh -o BatchMode=yes' ? ['ssh.variant=ssh'] : []),
        ]
      : []),
    `remote.${remote}.url=${origin.url}`,
  ];
  const args = [
    ...settings.flatMap((setting) => ['-c', setting]),
    'fetch',
    ...ONE_BRANCH,
    remote,
    `+refs/heads/${branch}:${main}`,
  ];
  const runner = host.gitPush?.(git);
  return whileChanging(async () => {
    if (!runner) return spawnBoundedGitFetch(git, args, repository, env, timeoutMs);
    return (await runner.run({ args, cwd: repository, env, timeoutMs })).exit === 0;
  });
}

/** The fetch itself. Its settings hold against a configuration that names programs, too. */
export async function fetchBranch(
  repository: string,
  main: string,
  programs: Programs,
  github: string | null,
  host: string,
): Promise<boolean> {
  const branch = REMOTE_MAIN.exec(main)?.[1];
  if (branch === undefined) return false;
  return fetchOne(repository, `+refs/heads/${branch}:${main}`, programs, github, host);
}

/** Fetch the selected GitHub commit with the same sign-in as delivery. No ref moves. */
export async function fetchGithubCommit(
  repository: string,
  commit: string,
  programs: Programs,
  github: string,
) {
  if (!/^[0-9a-f]{40}$/u.test(commit) || !programs.gh) return false;
  if ((await untrustedConfigurationKeys({ repository, git: programs.git })).length) return false;
  return fetchOne(repository, commit, programs, github, 'github.com', true);
}

/**
 * How Git reaches the project on GitHub: with the sign-in that the GitHub CLI holds and no other
 * program, and without ever asking anybody.
 */
export function githubLine(
  gh: string | undefined,
  github: string | null,
  host: string,
  more: readonly string[] = [],
) {
  // As in every other Git call of the observer: no variable points Git at another repository.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:(?:GIT|GCM)_|GH_HOST$|SystemRoot$)/iu.test(name),
    ),
  );
  const { remote, settings } = source(github, host);
  const configured = [...SETTINGS, ...settings, ...more].flatMap((setting) => ['-c', setting]);
  return {
    remote,
    args: [...configured, ...signIn(gh)],
    env: { ...environment, ...ALONE, GIT_NO_LAZY_FETCH: '1' } as NodeJS.ProcessEnv,
  };
}

function fetchOne(
  repository: string,
  refspec: string,
  { git, gh, timeoutMs = FETCH_TIMEOUT_MS }: Programs,
  github: string | null,
  host: string,
  commitOnly = false,
): Promise<boolean> {
  const integrity = commitOnly ? ['transfer.fsckObjects=true', 'http.followRedirects=false'] : [];
  const line = githubLine(gh, github, host, integrity);
  const args = [...line.args, 'fetch', ...ONE_BRANCH, line.remote, refspec];
  const env = { ...line.env, ...(commitOnly ? { GIT_CONFIG_NOSYSTEM: '1' } : {}) };
  return whileChanging(() => spawnBoundedGitFetch(git, args, repository, env, timeoutMs));
}

function spawnBoundedGitFetch(
  git: string,
  args: readonly string[],
  repository: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((done) => {
    try {
      const child = spawn(git, args, {
        cwd: repository,
        // For an object that is missing, Git would ask whatever address the configuration names, or
        // start the program there. A partial clone may need one: then the branch stays where it is
        // until the next fetch by hand, which the page names.
        env,
        stdio: 'ignore',
        windowsHide: true,
        // A group of its own, so all of it can be ended.
        detached: process.platform !== 'win32',
      });
      let settled = false;
      let stopping = false;
      let childGone = false;
      let stopDone = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (grace !== undefined) clearTimeout(grace);
        done(ok);
      };
      const finishAfterStop = () => {
        if (stopDone && childGone) finish();
      };
      const timer = setTimeout(() => {
        if (settled) return;
        stopping = true;
        // Whatever becomes of it, the collection does not wait for it any longer.
        child.unref();
        if (child.pid === undefined || childGone) {
          finish();
          return;
        }
        // Keep the bounded grace timer referenced until `finish()` clears it so a top-level await
        // (as in `main.ts`) does not exit with code 13 while waiting for `stop()` and child exit.
        grace = setTimeout(finish, STOP_GRACE_MS);
        stop(child.pid, (error) => {
          if (error !== null && !childGone) {
            try {
              child.kill('SIGKILL');
            } catch {
              // The process ended while taskkill was failing.
            }
          }
          stopDone = true;
          finishAfterStop();
        });
      }, timeoutMs);
      const onChildEnd = (result: number | null | Error) => {
        childGone = true;
        if (!stopping) {
          finish(result === 0);
          return;
        }
        finishAfterStop();
      };
      child.on('error', onChildEnd);
      child.on('exit', onChildEnd);
    } catch {
      done(false);
    }
  });
}
