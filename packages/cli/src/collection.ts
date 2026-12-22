// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from './host.ts';

// The host can name one store for the project it works for. This project keeps its own place, as it
// does when somebody types `temrax observe` in its folder.
const HOST_STORE = new RegExp(`^${observationVariablePrefix}(?:REPOSITORY|[A-Z0-9_]+_ROOT)$`, 'iu');

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the program that asked GitHub for this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  readonly gh: string;
}

/**
 * Starts `temrax observe` for a checkout in the background. It fetches the landing and asks GitHub
 * for the times of this one pull request. It never throws.
 */
export function startCollection(host: Host, delivered: Delivered): void {
  try {
    const environment = Object.fromEntries(
      Object.entries(host.environment).filter(([name]) => !HOST_STORE.test(name)),
    );
    const { checkout, name, pullRequest, gh } = delivered;
    const github = ['--github-repository', name, '--github-pull-request', String(pullRequest)];
    host.background?.(
      ['observe', '--repository', checkout, '--fetch', ...github, '--gh', gh],
      environment,
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
