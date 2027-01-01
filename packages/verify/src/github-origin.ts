import { isAbsolute } from 'node:path';

const hostname =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

export const isGithubHost = (value: string) => hostname.test(value);

/** Read only the host and repository. Only a missing Git setting means no origin.
 * A configured source that is not a GitHub URL cannot authorize an API call. Never return a raw URL, even in a diagnostic. */
export function parseGithubOrigin(url: string) {
  if (url.includes('\0')) return null;
  if (isAbsolute(url) || /^(?:file|http):\/\//u.test(url)) return null;
  const match =
    // With two accounts on GitHub the address over HTTPS often names one of them, never a password.
    /^(?:https:\/\/(?:[^/@:\\?#%\s]+@(?=github\.com\/))?([^/]+)\/|git@([^:]+):|ssh:\/\/git@([^/]+)\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(
      url,
    );
  if (!match || ['.', '..'].includes(match[4]!.split('/')[1]!)) return null;
  const host = match[1] ?? match[2] ?? match[3]!;
  return isGithubHost(host) ? { host, name: match[4]! } : null;
}
