import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { gitEnvironment, gitSettings, resolveCommit } from '@temrax/verify';

/** Resolve the exact local target of origin/HEAD without guessing a branch or fetching. */
export async function originDefault(repository: string, git: string) {
  const read = (...args: string[]) => {
    const { status, stdout } = spawnSync(git, [...gitSettings, ...args], {
      cwd: repository,
      env: gitEnvironment(),
      windowsHide: true,
    });
    return status === 0 && isUtf8(stdout) ? stdout.toString('utf8').replace(/\r?\n$/u, '') : '';
  };
  const ref = read('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
  if (!ref.startsWith('refs/remotes/origin/') || /[\0\r\n]/u.test(ref)) return null;
  // A missing remote ref must not resolve to a local branch with the same spelling.
  const object = read('show-ref', '--verify', '--hash', ref);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(object)) return null;
  const commit = await resolveCommit({ repository, git }, object);
  return commit === null ? null : { ref, commit };
}
