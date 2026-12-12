import { readWorkStatus, reapWork } from '@temrax/router';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT, type ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import { hostPath } from './settings.ts';

export function workControl(
  action: 'status' | 'reap',
  argv: readonly string[],
  host: Host,
): ExitCode {
  const options = parseOptions(
    argv,
    action === 'status' ? { '--job': 'value' } : { '--job': 'value', '--worktree': 'value' },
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
  const released = reapWork(state, tree, job);
  host.write(JSON.stringify({ released }));
  return released ? EXIT.passed : EXIT.jobBlocked;
}
