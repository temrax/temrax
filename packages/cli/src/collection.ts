// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { realpathSync } from 'node:fs';
import { delimiter, dirname, isAbsolute } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from './host.ts';
import { insideCheckout } from './observe-root.ts';

// The host can name one store for the project it works for. This project keeps its own place, as it
// does when somebody types `temrax observe` in its folder.
const HOST_STORE = new RegExp(`^${observationVariablePrefix}(?:REPOSITORY|[A-Z0-9_]+_ROOT)$`, 'iu');

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the programs that served this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  readonly git: string;
  readonly gh: string;
}

// The search path without any folder of a project, such as the `node_modules/.bin` that `npx` puts
// first. The Git that served the delivery comes first.
function searchPath(path: string, git: string): string {
  const trusted = path.split(delimiter).filter((entry) => {
    try {
      return isAbsolute(entry) && !insideCheckout(realpathSync.native(entry));
    } catch {
      return false;
    }
  });
  return [dirname(git), ...trusted].join(delimiter);
}

/** What the collection inherits: no store of another project, and no program of this one. */
function backgroundEnvironment({ platform, environment }: Host, git: string) {
  const isPath = (name: string) => (platform === 'win32' ? name.toUpperCase() : name) === 'PATH';
  const path = Object.entries(environment).find(([name]) => isPath(name))?.[1] ?? '';
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(([name]) => !HOST_STORE.test(name) && !isPath(name)),
    ),
    PATH: searchPath(path, git),
    // Windows would look for a program in the working folder first.
    NoDefaultCurrentDirectoryInExePath: '1',
  };
}

/**
 * Starts `temrax observe` for a checkout in the background. It fetches the landing and asks GitHub
 * for the times of this one pull request. It never throws.
 */
export function startCollection(host: Host, delivered: Delivered): void {
  try {
    const { checkout, name, pullRequest, git, gh } = delivered;
    const github = ['--github-repository', name, '--github-pull-request', String(pullRequest)];
    host.background?.(
      ['observe', '--repository', checkout, '--fetch', ...github, '--git', git, '--gh', gh],
      backgroundEnvironment(host, git),
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
