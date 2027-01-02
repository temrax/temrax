// The entry point can say what is starting before loading the commands and their adapters.
import { isCiEnvironment } from '@temrax/router';
import { startedByClient } from '@temrax/telemetry';
import type { Host } from './host.ts';

const starts = new Map([
  ['init', 'Looking for tests in the project.'],
  ['doctor', 'Checking the Temrax installation.'],
  ['observe', 'Reading project activity.'],
  ['deliver', 'Checking the branch for delivery.'],
]);

/** A broken stderr sink stops progress without changing the command's result. */
export function sayProgress(host: Host, line: string): boolean {
  try {
    host.output('stderr', Buffer.from(line));
    return true;
  } catch {
    return false;
  }
}

export function terminalStart(host: Host, [name, ...args]: readonly string[]) {
  const line = starts.get(name ?? '');
  if (!line || !host.terminal?.()) return;
  if (args.some((arg) => ['--json', '--help', '-h', '--version', '-v'].includes(arg))) return;
  if (name === 'deliver' && args.length > 0) return;
  if (name === 'observe' && ['emit', 'hook', 'session'].includes(args[0] ?? '')) return;
  const env = host.environment;
  if (
    startedByClient(env) ||
    env.CODEX_SANDBOX ||
    isCiEnvironment(env) ||
    env.TEMRAX_BACKGROUND_OBSERVE === '1'
  )
    return;
  sayProgress(host, line + '\n');
}
