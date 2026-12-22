// After a delivery the landing is known on GitHub only. The background collection asks once, as
// `git fetch` would, so the outcome is there without another command.
import { execFile, spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
};
// Git's helper for the network gives up by itself when nobody is left to end it.
const SETTINGS = [
  ...['http.lowSpeedLimit=1', 'http.lowSpeedTime=30'],
  // Some versions would set `origin/HEAD`, and a bundle brings refs of its own.
  ...['remote.origin.followRemoteHEAD=never', 'fetch.bundleURI='],
  ...[`core.hooksPath=${noHooksPath}`, 'core.fsmonitor=false'],
  // Windows keeps the certificates that the GitHub CLI trusts as well, those of a company included.
  ...(process.platform === 'win32' ? ['http.sslBackend=schannel'] : []),
  // SSH would start what its own configuration names.
  ...[
    'protocol.allow=never',
    ...['https', 'http', 'file'].map((way) => `protocol.${way}.allow=always`),
  ],
].flatMap((setting) => ['-c', setting]);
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
];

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
    const system = process.env.SystemRoot ?? 'C:\\Windows';
    const args = ['/PID', String(pid), '/T', '/F'];
    const options = { windowsHide: true, timeout: 5000 };
    execFile(join(system, 'System32', 'taskkill.exe'), args, options, () => done());
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // It ended in this very moment.
  }
  done();
}

/**
 * Brings the remote-tracking branch up to date and changes nothing else. A failure leaves the
 * collection as it is. `github` is the project's `owner/name` there: it is read over HTTPS, also when
 * its origin has an SSH address.
 */
export function fetchMain(
  repository: string,
  main: string,
  programs: { readonly git: string; readonly gh: string | undefined },
  github: string | null,
): Promise<void> {
  const { git, gh } = programs;
  const branch = REMOTE_MAIN.exec(main)?.[1];
  if (branch === undefined) return Promise.resolve();
  // As in every other Git call of the observer: no variable points Git at another repository.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:GIT|GCM)_/iu.test(name)),
  );
  // The certificates that the GitHub CLI was given. Git knows the same file by another name.
  const { SSL_CERT_FILE: trusted } = process.env;
  const certificates = trusted ? { GIT_SSL_CAINFO: trusted } : {};
  const origin = github === null ? 'origin' : `https://github.com/${github}.git`;
  const refspec = `+refs/heads/${branch}:${main}`;
  return new Promise((done) => {
    try {
      const child = spawn(
        git,
        [...[...SETTINGS, ...signIn(gh)], ...['fetch', ...ONE_BRANCH, origin, refspec]],
        {
          cwd: repository,
          env: { ...environment, ...ALONE, ...certificates },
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
