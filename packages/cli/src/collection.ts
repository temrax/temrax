// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from './host.ts';

// The host can name one store for the project it works for. This project keeps its own place, as it
// does when somebody types `temrax observe` in its folder.
const HOST_STORE = new RegExp(`^${observationVariablePrefix}(?:REPOSITORY|[A-Z0-9_]+_ROOT)$`, 'iu');

/** Starts `temrax observe` for a checkout in the background. It never throws. */
export function startCollection(host: Host, checkout: string): void {
  try {
    const environment = Object.fromEntries(
      Object.entries(host.environment).filter(([name]) => !HOST_STORE.test(name)),
    );
    host.background?.(['observe', '--repository', checkout], environment);
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
