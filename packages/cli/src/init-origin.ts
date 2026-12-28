// A plain setup outside GitHub needs no platform client. A failed read is never a fresh tip.
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostedProject } from '@temrax/observer';
import { disposableFolder } from '@temrax/supervisor/host';
import { pinnedGithubHost } from './github-site.ts';
import { parsePushOrigin, resolveSshConfigHost } from './git-push.ts';
import type { Host } from './host.ts';
import { baseBranchMessage, runGit } from './init-advice.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { transportEnvironment } from './records-fetch.ts';
import { gitExecutable } from './settings.ts';

const supportDeliver =
  'You can use setup, verify run, observe, ui and single-user deliver here. Reviews on the request, team mode and a merge queue are not available on this host.';
const supportNeedsRemote =
  'You can use setup, verify run, observe and ui here. Single-user deliver requires an HTTPS or SSH origin; reviews on the request, team mode and a merge queue are not available on this host.';
const supportNeedsCleanUrl =
  'You can use setup, verify run, observe and ui here. Single-user deliver requires removing the password from the origin address; reviews on the request, team mode and a merge queue are not available on this host.';

function remoteMain(host: Host, remote: string): string | null {
  const local = isAbsolute(remote);
  if (!local && !/^https:\/\/[\w.-]+(?::\d+)?\/[\w./~-]+$/iu.test(remote)) return null;
  let home: string | undefined;
  try {
    home = disposableFolder('temrax-records-home', host.home);
    const git = gitExecutable(host, parseOptions([], {}));
    const answer = execFileSync(git, ['ls-remote', '--refs', '--', remote, 'refs/heads/main'], {
      cwd: home,
      env: {
        ...transportEnvironment(home),
        GIT_ALLOW_PROTOCOL: local ? 'file' : 'https',
        GIT_CEILING_DIRECTORIES: home,
      },
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    });
    return /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\trefs\/heads\/main$/mu.exec(answer)?.[1] ?? null;
  } catch {
    return null;
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}

/** No origin, several origins, GitHub and pinned Enterprise hosts keep their existing checkout checks. */
export async function otherSetup(host: Host, root: string, checkRemote = true) {
  let git: string;
  try {
    git = gitExecutable(host, parseOptions([], {}));
  } catch {
    return null;
  }
  if ((await pinnedGithubHost({ repository: root, git })) !== null) return null;
  const raw = runGit(host, root, [
    'config',
    '--no-includes',
    '--null',
    '--get-all',
    'remote.origin.url',
  ]);
  const address = raw && /^([^\0\r\n]+)\0$/u.exec(raw)?.[1];
  if (!address) return null;
  const parsed = parsePushOrigin(address, (alias) => resolveSshConfigHost(host.home, alias));
  if (parsed.kind === 'github') return null;
  const project = hostedProject(address);
  let remote: string | null = null;
  if (address.startsWith('file://')) {
    try {
      remote = fileURLToPath(address);
    } catch {
      remote = null;
    }
  } else if (isAbsolute(address)) {
    remote = address;
  } else if (project) {
    remote = address;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//iu.test(address) && !address.includes('::')) {
    remote = resolve(root, address);
  }
  const support =
    parsed.kind === 'push'
      ? supportDeliver
      : parsed.reason === 'credentials_in_url'
        ? supportNeedsCleanUrl
        : supportNeedsRemote;
  const main =
    checkRemote && remote !== null
      ? runGit(host, root, ['rev-parse', '--verify', 'refs/heads/main'])?.trim()
      : null;
  const tip = main && remote !== null ? remoteMain(host, remote) : null;
  if (tip && tip !== main) throw new CliRefusal('base_changed', baseBranchMessage('main'));
  return {
    checked: tip !== null,
    note: tip ? support : support + ' Local main was not checked against origin/main.',
  };
}
