// After a delivery the landing is known on GitHub only. The background collection asks once, as
// `git fetch` would, so the outcome is there without another command.
import { execFile } from 'node:child_process';

const REMOTE_MAIN = /^refs\/remotes\/origin\/([A-Za-z0-9._/-]{1,240})$/u;
const FETCH_TIMEOUT_MS = 60_000;

/** Brings the remote-tracking branch up to date. A failure leaves the collection as it is. */
export function fetchMain(repository: string, git: string, main: string): Promise<void> {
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
        ...['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance'],
        'origin',
        `+refs/heads/${branch}:${main}`,
      ],
      {
        cwd: repository,
        // Nobody is there to answer a question.
        env: { ...environment, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        windowsHide: true,
        timeout: FETCH_TIMEOUT_MS,
      },
      () => done(),
    );
  });
}
