import { isRecord, supportedVersion } from './json.ts';

// Only a successful, empty tree listing proves absence. A malformed entry or
// failure to inspect the protected commit cannot grant the exception.
export const QUEUE_COMMAND_PATH = 'packages/cli/src/gate-queue-run.ts';
export function queueEntry(commit: string): string[] {
  return ['ls-tree', '-z', commit, '--', QUEUE_COMMAND_PATH];
}

// A broken pinned tool cannot judge its own replacement. Allow only changes to
// the running wrapper, its required workflow and the commit pin. The protected
// base chooses the mode. CI, the queue subject and the next workflow still have to pass.
export function repairOnly(config: unknown, paths: readonly string[]): boolean {
  if (!isRecord(config) || !supportedVersion(config.schemaVersion)) return false;
  const operation = config.operation;
  return (
    typeof operation === 'object' &&
    operation !== null &&
    'mode' in operation &&
    operation.mode === 'single-user' &&
    paths.length > 0 &&
    paths.every(
      (path) =>
        path === 'temrax.pin.json' ||
        path === '.github/workflows/queue-gate.yml' ||
        /^scripts\/queue-gate\/v5\/[a-z][a-z0-9-]*\.ts$/u.test(path),
    )
  );
}
