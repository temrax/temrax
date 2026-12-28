// A plain setup outside GitHub needs no platform client. A failed read is never a fresh tip.
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hostedProject } from '@temrax/observer';
import { disposableFolder } from '@temrax/supervisor/host';
import { pinnedGithubHost } from './github-site.ts';
import { parsePushOrigin, pushTransportEnvironment, resolveSshConfigHost } from './git-push.ts';
import type { Host } from './host.ts';
import { baseBranchMessage, runGit } from './init-advice.ts';
import { parseOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { transportEnvironment } from './records-fetch.ts';
import { gitExecutable } from './settings.ts';

const noHooksPath = join(fileURLToPath(import.meta.url), 'no-hooks');

const supportDeliver =
  'You can use setup, verify run, observe, ui and single-user deliver here. Reviews on the request, team mode and a merge queue are not available on this host.';
const supportNeedsRemote =
  'You can use setup, verify run, observe and ui here. Single-user deliver requires an HTTPS or SSH origin; reviews on the request, team mode and a merge queue are not available on this host.';
const supportNeedsCleanUrl =
  'You can use setup, verify run, observe and ui here. Single-user deliver requires removing the password from the origin address; reviews on the request, team mode and a merge queue are not available on this host.';
const uncheckedDefault = 'Local main was not checked against origin/main.';

const TLS_ERROR =
  /ssl certificate|certificate verify failed|self[- ]signed certificate|unable to get local issuer certificate|unable to verify the first certificate|sec_e_untrusted_root|cert_e_|untrusted root|unknown ca|certificate chain|tlsv1 alert/iu;
const AUTH_ERROR =
  /authentication failed|could not read username|terminal prompts disabled|authorization failed|returned error:\s*(?:401|403)|http basic: access denied|user interactivity has been disabled|unable to get (?:password|username|credentials)|logon failed/iu;
const REACH_ERROR =
  /could not resolve host|failed to connect|connection refused|timed out|unable to access|network is unreachable|name or service not known/iu;

const hasEnv = (env: NodeJS.ProcessEnv, upperName: string): boolean =>
  Object.keys(env).some((key) => key.toUpperCase() === upperName);

function readLocalTlsOption(host: Host, root: string, key: string, remote: string): string | null {
  const raw = runGit(host, root, [
    'config',
    '--no-includes',
    '--local',
    '--null',
    '--get-urlmatch',
    key,
    remote,
  ]);
  const value = raw?.split('\0')[0]?.trim() ?? '';
  if (!value || /[\x00-\x1f\x7f]/u.test(value)) return null;
  return value;
}

/** Reads only non-executable TLS trust settings from the checkout's local `.git/config`. */
function localTlsOptions(host: Host, root: string, remote: string): string[] {
  const args: string[] = [];
  const caInfo = readLocalTlsOption(host, root, 'http.sslcainfo', remote);
  if (caInfo) args.push('-c', `http.sslCAInfo=${caInfo}`);
  const caPath = readLocalTlsOption(host, root, 'http.sslcapath', remote);
  if (caPath) args.push('-c', `http.sslCAPath=${caPath}`);
  const backend = readLocalTlsOption(host, root, 'http.sslbackend', remote)?.toLowerCase();
  if (backend === 'openssl' || backend === 'schannel')
    args.push('-c', `http.sslBackend=${backend}`);
  return args;
}

function classifyRemoteMainFailure(
  stderr: string,
  code: string | number | null | undefined,
  killed: boolean,
): string | null {
  if (TLS_ERROR.test(stderr))
    return 'Local main was not checked against origin/main because Git did not trust the server certificate.';
  if (AUTH_ERROR.test(stderr))
    return 'Local main was not checked against origin/main because the server required authentication.';
  if (killed || code === 'ETIMEDOUT' || REACH_ERROR.test(stderr))
    return 'Local main was not checked against origin/main because the server could not be reached.';
  return null;
}

function runLsRemote(
  git: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: string | number | null | undefined;
  readonly killed: boolean;
}> {
  return new Promise((done) => {
    execFile(
      git,
      args,
      { cwd, env, timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) {
          done({ ok: true, stdout, stderr, code: 0, killed: false });
          return;
        }
        const failure = error as NodeJS.ErrnoException & { readonly killed?: boolean };
        done({
          ok: false,
          stdout,
          stderr,
          code: failure.code,
          killed: Boolean(failure.killed),
        });
      },
    );
  });
}

async function remoteMain(
  host: Host,
  root: string,
  remote: string,
  isHttpsPush: boolean,
): Promise<{ readonly tip: string | null; readonly reason: string | null }> {
  const local = isAbsolute(remote);
  if (!local && !isHttpsPush) return { tip: null, reason: null };
  let home: string | undefined;
  try {
    home = disposableFolder('temrax-records-home', host.home);
    const git = gitExecutable(host, parseOptions([], {}));
    const args = local
      ? ['ls-remote', '--refs', '--', remote, 'refs/heads/main']
      : [
          '-c',
          `core.hooksPath=${noHooksPath}`,
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.askPass=',
          '-c',
          'protocol.allow=never',
          '-c',
          'protocol.https.allow=always',
          '-c',
          'credential.interactive=never',
          ...localTlsOptions(host, root, remote),
          'ls-remote',
          '--refs',
          '--',
          remote,
          'refs/heads/main',
        ];
    const baseEnv = local
      ? {
          ...transportEnvironment(home),
          GIT_ALLOW_PROTOCOL: 'file',
          GIT_CEILING_DIRECTORIES: home,
        }
      : (() => {
          const pushEnv = pushTransportEnvironment(host.environment, 'https');
          return {
            ...pushEnv,
            ...(hasEnv(pushEnv, 'HOME') ? {} : { HOME: host.home }),
            ...(hasEnv(pushEnv, 'USERPROFILE') ? {} : { USERPROFILE: host.home }),
            GIT_CEILING_DIRECTORIES: home,
          };
        })();
    const result = await runLsRemote(git, args, home, baseEnv);
    if (!result.ok) {
      return {
        tip: null,
        reason: local ? null : classifyRemoteMainFailure(result.stderr, result.code, result.killed),
      };
    }
    const tip =
      /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\trefs\/heads\/main$/mu.exec(result.stdout)?.[1] ?? null;
    return { tip, reason: null };
  } catch {
    return { tip: null, reason: null };
  } finally {
    if (home) {
      await rm(home, { recursive: true, force: true }).catch(() => undefined);
    }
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
  const isHttpsPush = parsed.kind === 'push' && parsed.origin.protocol === 'https';
  const check =
    main && remote !== null
      ? await remoteMain(host, root, remote, isHttpsPush)
      : { tip: null, reason: null };
  if (check.tip && check.tip !== main)
    throw new CliRefusal('base_changed', baseBranchMessage('main'));
  return {
    checked: check.tip !== null,
    note: check.tip ? support : `${support} ${check.reason ?? uncheckedDefault}`,
  };
}
