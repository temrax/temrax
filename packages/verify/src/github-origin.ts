import { isAbsolute } from 'node:path';

const hostname =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/** Read only the host and repository. A single local mirror or HTTP fetch source is
 * independent of a GitHub adapter. Never return a raw URL, even in a diagnostic. */
export function parseGithubOrigin(url: string) {
  if (url.includes('\0')) return null;
  if (isAbsolute(url) || /^(?:file|http):\/\//u.test(url)) return undefined;
  const match =
    /^(?:https:\/\/([^/]+)\/|git@([^:]+):|ssh:\/\/git@([^/]+)\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(
      url,
    );
  if (!match || ['.', '..'].includes(match[4]!.split('/')[1]!)) return null;
  const host = match[1] ?? match[2] ?? match[3]!;
  return hostname.test(host) ? { host, name: match[4]! } : null;
}
