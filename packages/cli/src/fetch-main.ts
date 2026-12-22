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
// Git, its credential manager and SSH each ask in a way of their own. Nobody is there to answer.
const SILENT = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
  SSH_ASKPASS: '',
  SSH_ASKPASS_REQUIRE: 'never',
  GCM_INTERACTIVE: 'never',
};
// Git's helper for the network gives up by itself when nobody is left to end it.
const SETTINGS = [
  ...['http.lowSpeedLimit=1', 'http.lowSpeedTime=30'],
  // Some versions would set `origin/HEAD`, and a bundle brings refs of its own.
  ...['remote.origin.followRemoteHEAD=never', 'fetch.bundleURI='],
  `core.hooksPath=${noHooksPath}`,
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
 * collection as it is.
 */
export function fetchMain(
  repository: string,
  main: string,
  { git, gh }: { readonly git: string; readonly gh: string | undefined },
): Promise<void> {
  const branch = REMOTE_MAIN.exec(main)?.[1];
  if (branch === undefined) return Promise.resolve();
  // As in every other Git call of the observer: no variable points Git at another repository.
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(?:GIT|GCM)_/iu.test(name)),
  );
  const refspec = `+refs/heads/${branch}:${main}`;
  return new Promise((done) => {
    try {
      const child = spawn(
        git,
        [...[...SETTINGS, ...signIn(gh)], ...['fetch', ...ONE_BRANCH, 'origin', refspec]],
        {
          cwd: repository,
          env: { ...environment, ...SILENT },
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
