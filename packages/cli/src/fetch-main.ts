// After a delivery the landing is known on GitHub only. The background collection asks once, as
// `git fetch` would, so the outcome is there without another command.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REMOTE_MAIN = /^refs\/remotes\/origin\/([A-Za-z0-9._/-]{1,240})$/u;
const FETCH_TIMEOUT_MS = 60_000;
// Git's own helper outlives a stopped Git, so it gives up by itself when the server falls silent.
const PATIENCE = ['-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=30'];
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

// No helper that the user or the project configured starts, since each may ask or write as it likes.
// The GitHub CLI that served the delivery answers with the sign-in it holds and never asks.
const signIn = (gh: string | undefined) => [
  ...['-c', 'credential.helper='],
  ...(gh === undefined
    ? []
    : ['-c', `credential.helper=!'${gh.replaceAll("'", "'\\''")}' auth git-credential`]),
];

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
  return new Promise((done) => {
    execFile(
      git,
      [
        ...['-c', `core.hooksPath=${noHooksPath}`, ...PATIENCE, ...signIn(gh)],
        ...['fetch', '--quiet', '--no-tags', '--no-recurse-submodules'],
        ...['--no-auto-maintenance', '--no-write-fetch-head'],
        'origin',
        `+refs/heads/${branch}:${main}`,
      ],
      {
        cwd: repository,
        env: { ...environment, ...SILENT },
        windowsHide: true,
        timeout: FETCH_TIMEOUT_MS,
      },
      () => done(),
    );
  });
}
