// Whether a completed Codex attempt read the view at all. A reviewer whose commands all failed, or
// whose sandbox launcher could not start a command, answers from nothing it read; that answer is no
// review and must never become a verdict (`docs/design/review-command.md`, "A reviewer that read
// nothing").
import type { CommandRun } from '../types.ts';

/** Why a completed attempt is void. */
export type VoidCause = 'view_unread' | 'sandbox_unavailable';

// The closed list of sandbox launcher failures, as a failed command's output names them: the
// launcher's own error line, which starts the output, and the Windows call that failed in it. The
// output of a command that exited 0 is never read for them: it may show files that name them.
export const LAUNCHER_PREFIX = 'MXC launcher:';
export const LAUNCHER_PHRASE = 'CreateProcessSecurityEnvironment failed';

export const VOID_DETAIL: Readonly<Record<VoidCause, string>> = {
  view_unread:
    'view_unread: no command of the attempt exited 0 in the checkout; the answer is no review',
  sandbox_unavailable:
    'sandbox_unavailable: a failed command names the sandbox launcher failure; the answer is no review',
};

/** Whether a failed command's output names the sandbox launcher failure. */
export function namesLauncherFailure(output: string): boolean {
  return output.trimStart().startsWith(LAUNCHER_PREFIX) || output.includes(LAUNCHER_PHRASE);
}

// A folder as the client names it, in a form two names of one folder share: forward slashes, no
// trailing slash, and a Windows drive path or a UNC path (`//host/share/…`) in lower case (their
// file systems ignore case). A `file:` URL is read as its path, a host other than `localhost` as
// the host of a UNC path. A name with a `.` or `..` segment is null, as is anything else
// unreadable: such a name is never the checkout or a folder below it.
function folderForm(folder: string): string | null {
  let path = folder;
  if (/^file:/iu.test(folder)) {
    let url: URL;
    try {
      url = new URL(folder);
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    if (url.host !== '' && url.host !== 'localhost') path = `//${url.host}${path}`;
    else if (/^\/[A-Za-z]:\//u.test(path)) path = path.slice(1);
  }
  const slashed = path.replace(/\\/gu, '/').replace(/\/+$/u, '');
  if (slashed.split('/').some((segment) => segment === '.' || segment === '..')) return null;
  if (/^[A-Za-z]:(?:\/|$)/u.test(slashed) || /^\/\/[^/]+\/[^/]/u.test(slashed))
    return slashed.toLowerCase();
  return slashed.startsWith('/') ? slashed : null;
}

/** Whether a command's working folder is the checkout or a folder below it. */
export function insideCheckout(cwd: string | null, checkout: string): boolean {
  if (cwd === null) return false;
  const folder = folderForm(cwd);
  const root = folderForm(checkout);
  if (folder === null || root === null) return false;
  return folder === root || folder.startsWith(`${root}/`);
}

/**
 * The cause that voids a completed attempt, or null when it read the view. `commands` is every
 * command the client's session record holds, `checkout` the attempt's checkout as the client names
 * it. A failed command (any exit code but 0, or none) that names the launcher failure voids the
 * attempt as `sandbox_unavailable`; otherwise an attempt without one command that exited 0 in the
 * checkout is `view_unread`, also one that ran no command or whose record lists none.
 */
export function voidAttempt(
  commands: readonly CommandRun[] | undefined,
  checkout: string,
): VoidCause | null {
  const runs = commands ?? [];
  if (runs.some((run) => run.exitCode !== 0 && namesLauncherFailure(run.output)))
    return 'sandbox_unavailable';
  if (!runs.some((run) => run.exitCode === 0 && insideCheckout(run.cwd, checkout)))
    return 'view_unread';
  return null;
}
