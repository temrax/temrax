// After a delivery the landing is known on GitHub only. The background collection asks once, as
// `git fetch` would, so the outcome is there without another command.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refTips, untrustedConfigurationKeys } from '@temrax/verify';
import { WINDOWS } from './collection.ts';

const REMOTE_MAIN = /^refs\/remotes\/origin\/([A-Za-z0-9._/-]{1,240})$/u;
/** Together with the questions to GitHub (`observe-github.ts`) the network gets less than a minute. */
const FETCH_TIMEOUT_MS = 35_000;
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
function source(github: string | null) {
  const over = (ways: readonly string[]) => ways.map((way) => `protocol.${way}.allow=always`);
  if (github === null) return { remote: 'origin', settings: over(['https', 'http', 'file']) };
  // A section of `.git/config` with the address as its name would lead elsewhere. Nobody knows this name.
  const remote = `collection-${randomUUID()}`;
  const address = `remote.${remote}.url=https://github.com/${github}.git`;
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
function stop(pid: number, done: () => void) {
  if (process.platform === 'win32') {
    const args = ['/PID', String(pid), '/T', '/F'];
    const options = { windowsHide: true, timeout: 5000, env: { SystemRoot: WINDOWS } };
    execFile(join(WINDOWS, 'System32', 'taskkill.exe'), args, options, () => done());
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It ended in this very moment.
  }
  done();
}

interface Programs {
  readonly git: string;
  readonly gh: string | undefined;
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
): Promise<void> {
  const project = { repository, git: programs.git };
  try {
    if ((await untrustedConfigurationKeys(project)).length > 0) return;
    // Git would move the branch that a symbolic ref names.
    if ((await refTips(project, [main])).some((tip) => tip.split('\0')[2] !== '')) return;
  } catch {
    return;
  }
  await fetchBranch(repository, main, programs, github);
}

/** The fetch itself. Its settings hold against a configuration that names programs, too. */
export function fetchBranch(
  repository: string,
  main: string,
  { git, gh }: Programs,
  github: string | null,
): Promise<void> {
  const branch = REMOTE_MAIN.exec(main)?.[1];
  if (branch === undefined) return Promise.resolve();
  // As in every other Git call of the observer: no variable points Git at another repository.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:(?:GIT|GCM)_|SystemRoot$)/iu.test(name)),
  );
  const { remote, settings } = source(github);
  const configured = [...SETTINGS, ...settings].flatMap((setting) => ['-c', setting]);
  const refspec = `+refs/heads/${branch}:${main}`;
  return new Promise((done) => {
    try {
      const child = spawn(
        git,
        [...configured, ...signIn(gh), 'fetch', ...ONE_BRANCH, remote, refspec],
        {
          cwd: repository,
          // Git would ask another remote for an object that is missing, with the program it names.
          env: { ...environment, ...ALONE, ...(github === null ? { GIT_NO_LAZY_FETCH: '1' } : {}) },
          stdio: 'ignore',
          windowsHide: true,
          // A group of its own, so all of it can be ended.
          detached: process.platform !== 'win32',
        },
      );
      const timer = setTimeout(() => {
        // Whatever becomes of it, the collection does not wait for it any longer.
        child.unref();
        stop(child.pid!, done);
      }, FETCH_TIMEOUT_MS);
      const end = () => {
        clearTimeout(timer);
        done();
      };
      child.on('error', end);
      child.on('exit', end);
    } catch {
      done();
    }
  });
}
