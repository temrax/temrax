import { readWorkStatus, reapWork, workGitExecutable } from '@temrax/router';
import { commonDirectory } from '@temrax/verify';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import { gitExecutable, hostPath } from './settings.ts';

export async function workControl(
  action: 'status' | 'reap',
  argv: readonly string[],
  host: Host,
): Promise<ExitCode> {
  const options = parseOptions(
    argv,
    action === 'status'
      ? { '--job': 'value' }
      : { '--job': 'value', '--worktree': 'value', '--git': 'value' },
  );
  const job = requiredValue(options, '--job');
  const { state } = placesOf(host.home);
  if (action === 'status') {
    const status = readWorkStatus(state, job);
    if (!status) throw new CliRefusal('invalid_request', 'no readable work status');
    host.write(JSON.stringify(status));
    return EXIT.passed;
  }
  const tree = hostPath(host, requiredValue(options, '--worktree'), '--worktree');
  let released = false;
  try {
    const git = workGitExecutable(tree, gitExecutable(host, options));
    const common = await commonDirectory({ repository: tree, git });
    released = reapWork(state, tree, job, common);
  } catch {
    // Without the common Git directory there is no reservation to release.
  }
  host.write(JSON.stringify({ released }));
  return released ? EXIT.passed : EXIT.jobBlocked;
}
