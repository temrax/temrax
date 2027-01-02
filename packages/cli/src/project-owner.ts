import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

// Use only Git's diagnosis. Its paths, owner names and suggested global exceptions stay private.
export function ownerAdvice(stderr: string): string | null {
  if (!/^fatal: detected dubious ownership in repository at /mu.test(stderr)) return null;
  const why = /may refer to a non-local directory/u.test(stderr)
    ? 'Git refused this project on a network drive. Clone it to a local disk under your account.'
    : 'Git could not confirm that your account owns this project. Check the owner or clone the project again under your account. Keep the original folder until you have moved your work.';
  return (
    why +
    ' Temrax runs Git without the safe.directory exceptions in your personal or system configuration.'
  );
}

// A missing HEAD is normal in a new project. Only Git's own ownership refusal rules it out.
export function refuseUnownedCheckout(target: GitRepository): void {
  const advice = projectOwnerAdvice(target);
  if (advice) throw new CliRefusal('checkout_refused', advice);
}

/** Only for advice after Git has already refused a checkout. */
export function projectOwnerAdvice({ git, repository }: GitRepository): string | null {
  if (!existsSync(join(repository, '.git'))) return null;
  const answer = spawnSync(git, ['-C', repository, ...gitSettings, 'rev-parse', '--git-dir'], {
    env: gitEnvironment(),
    windowsHide: true,
    timeout: 15000,
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  return answer.status === 0 || typeof answer.stderr !== 'string'
    ? null
    : ownerAdvice(answer.stderr);
}
