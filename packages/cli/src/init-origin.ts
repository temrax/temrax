// A plain setup outside GitHub needs no platform client. A failed read is never a fresh tip.
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostedProject } from '@temrax/observer';
import { disposableFolder } from '@temrax/supervisor/host';
import { isBranchName } from '@temrax/vcs-github';
import { pinnedGithubHost, type InitSite } from './github-site.ts';
import {
  buildBatchSshCommand,
  gitPushCommand,
  parseExactRefTip,
  parsePushOrigin,
  pushTransportArgs,
  pushTransportEnvironment,
  readUserSshCommand,
  resolveSshConfigHost,
  type PushOrigin,
} from './git-push.ts';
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

type RemoteTarget =
  | { readonly kind: 'push'; readonly origin: PushOrigin }
  | { readonly kind: 'local'; readonly path: string };

function localBranch(host: Host, root: string): string | null {
  const originHead = runGit(host, root, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']);
  const originMatch = originHead && /^refs\/remotes\/origin\/([^\r\n]+)\r?\n?$/u.exec(originHead);
  if (originMatch?.[1] && isBranchName(originMatch[1])) return originMatch[1];
  const head = runGit(host, root, ['symbolic-ref', '--quiet', 'HEAD']);
  const headMatch = head && /^refs\/heads\/([^\r\n]+)\r?\n?$/u.exec(head);
  if (headMatch?.[1] && isBranchName(headMatch[1])) return headMatch[1];
  if (runGit(host, root, ['rev-parse', '--verify', 'refs/heads/main'])?.trim()) return 'main';
  return null;
}

async function remoteBranchTip(
  host: Host,
  git: string,
  branch: string,
  target: RemoteTarget,
  repository: string,
): Promise<string | null> {
  let home: string | undefined;
  try {
    home = realpathSync.native(disposableFolder('temrax-records-home', host.home));
    if (target.kind === 'local') {
      const answer = execFileSync(
        git,
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.file.allow=always',
          'ls-remote',
          '--refs',
          '--',
          target.path,
          `refs/heads/${branch}`,
        ],
        {
          cwd: home,
          env: {
            ...transportEnvironment(home),
            GIT_ALLOW_PROTOCOL: 'file',
            GIT_CEILING_DIRECTORIES: home,
          },
          timeout: 5000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          encoding: 'utf8',
        },
      );
      return parseExactRefTip(answer, branch);
    }
    const room = join(home, 'room.git');
    mkdirSync(room, { recursive: true });
    const runner = host.gitPush?.(git) ?? gitPushCommand(git);
    const env: NodeJS.ProcessEnv = {
      ...pushTransportEnvironment(host.environment, target.origin.protocol, repository),
      GIT_CEILING_DIRECTORIES: room,
    };
    const sshCommand =
      target.origin.protocol === 'ssh'
        ? buildBatchSshCommand(readUserSshCommand(git, room, env, host.environment))
        : undefined;
    const result = await runner.run({
      args: pushTransportArgs(
        room,
        target.origin.protocol,
        ['ls-remote', '--refs', '--', target.origin.url, `refs/heads/${branch}`],
        sshCommand,
      ),
      cwd: room,
      env,
      timeoutMs: 5000,
    });
    if (result.exit !== 0) return null;
    return parseExactRefTip(result.stdout, branch);
  } catch {
    return null;
  } finally {
    if (home) rmSync(home, { recursive: true, force: true });
  }
}

/** No origin, several origins, GitHub and pinned Enterprise hosts keep their existing checkout checks. */
export async function otherSetup(host: Host, root: string, site: InitSite, checkRemote: boolean) {
  let git: string;
  try {
    git = gitExecutable(host, parseOptions([], {}));
  } catch {
    return null;
  }
  if ((await pinnedGithubHost({ repository: root, git }, site)) !== null) return null;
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
  let target: RemoteTarget | null = null;
  if (parsed.kind === 'push') {
    target = { kind: 'push', origin: parsed.origin };
  } else if (address.startsWith('file://')) {
    try {
      const path = fileURLToPath(address);
      if (isAbsolute(path)) target = { kind: 'local', path };
    } catch {
      target = null;
    }
  } else if (isAbsolute(address)) {
    target = { kind: 'local', path: address };
  } else if (
    !hostedProject(address) &&
    !/^[a-z][a-z0-9+.-]*:\/\//iu.test(address) &&
    !address.includes('::')
  ) {
    target = { kind: 'local', path: resolve(root, address) };
  }
  const support =
    parsed.kind === 'push'
      ? supportDeliver
      : parsed.reason === 'credentials_in_url'
        ? supportNeedsCleanUrl
        : supportNeedsRemote;
  const branch = localBranch(host, root);
  const localTip =
    checkRemote && branch !== null && target !== null
      ? (runGit(host, root, ['rev-parse', '--verify', `refs/heads/${branch}`])?.trim() ?? null)
      : null;
  const tip =
    localTip && branch !== null && target !== null
      ? await remoteBranchTip(host, git, branch, target, root)
      : null;
  if (tip && branch !== null && tip !== localTip)
    throw new CliRefusal('base_changed', baseBranchMessage(branch, branch));
  const unchecked =
    branch !== null
      ? ` Local ${branch} was not checked against origin/${branch}.`
      : ' The local checkout was not checked against origin.';
  return {
    checked: tip !== null,
    note: tip ? support : support + unchecked,
  };
}
