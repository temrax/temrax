// A plain setup outside GitHub needs no platform client. A failed read is never a fresh tip.
import { execFile, execFileSync } from 'node:child_process';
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
const uncheckedInspect =
  'Local main was not checked against origin/main. To see why, run "git ls-remote origin refs/heads/main".';

const hasEnv = (env: NodeJS.ProcessEnv, upperName: string): boolean =>
  Object.keys(env).some((key) => key.toUpperCase() === upperName);

const readEnvValue = (
  env: Readonly<Record<string, string | undefined>>,
  upperName: string,
): string | null => {
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upperName) found = value;
  }
  const trimmed = found?.trim() ?? '';
  return trimmed && !/[\x00-\x1f\x7f]/u.test(trimmed) ? trimmed : null;
};

const resolveCheckoutPath = (root: string, value: string): string =>
  isAbsolute(value) || /^~(?:[\\/]|$)/u.test(value) ? value : resolve(root, value);

interface ResolvedConfig {
  readonly scope: string;
  readonly value: string;
}

function readResolvedTlsOption(
  git: string,
  root: string,
  env: NodeJS.ProcessEnv,
  key: string,
  remote: string,
): ResolvedConfig | null {
  try {
    const raw = execFileSync(
      git,
      [
        '-C',
        root,
        '-c',
        'core.fsmonitor=false',
        'config',
        '--no-includes',
        '--show-scope',
        '--null',
        '--get-urlmatch',
        key,
        remote,
      ],
      {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        windowsHide: true,
      },
    );
    const [scope, rawValue] = raw.split('\0');
    const value = rawValue?.trim() ?? '';
    if (!scope || !value || /[\x00-\x1f\x7f]/u.test(value)) return null;
    return { scope, value };
  } catch {
    return null;
  }
}

const isLocalScope = (scope: string): boolean => scope === 'local' || scope === 'worktree';

/**
 * Resolves only non-executable TLS trust settings using Git's exact URL-match precedence across
 * system, global, and checkout config plus environment CA variables (`GIT_SSL_CAINFO`,
 * `GIT_SSL_CAPATH`, `CURL_CA_BUNDLE`, `SSL_CERT_FILE`). Relative checkout paths are resolved
 * against `root` before running `ls-remote` in the disposable directory.
 */
function tlsSettings(
  host: Host,
  git: string,
  root: string,
  configEnv: NodeJS.ProcessEnv,
  remote: string,
): { readonly args: readonly string[]; readonly extraEnv: NodeJS.ProcessEnv } {
  const args: string[] = [];
  const extraEnv: NodeJS.ProcessEnv = {};

  const gitSslCaInfo = readEnvValue(host.environment, 'GIT_SSL_CAINFO');
  if (gitSslCaInfo) extraEnv.GIT_SSL_CAINFO = resolveCheckoutPath(root, gitSslCaInfo);
  const gitSslCaPath = readEnvValue(host.environment, 'GIT_SSL_CAPATH');
  if (gitSslCaPath) extraEnv.GIT_SSL_CAPATH = resolveCheckoutPath(root, gitSslCaPath);

  const caInfo = readResolvedTlsOption(git, root, configEnv, 'http.sslcainfo', remote);
  const caPath = readResolvedTlsOption(git, root, configEnv, 'http.sslcapath', remote);
  const backend = readResolvedTlsOption(git, root, configEnv, 'http.sslbackend', remote);
  const schannelCa = readResolvedTlsOption(
    git,
    root,
    configEnv,
    'http.schannelusesslcainfo',
    remote,
  );

  let envCaForwarded = false;
  if (caInfo && isLocalScope(caInfo.scope)) {
    args.push('-c', `http.${remote}.sslCAInfo=${resolveCheckoutPath(root, caInfo.value)}`);
  } else if (!gitSslCaInfo && (!caInfo || caInfo.scope === 'system')) {
    const envCa =
      readEnvValue(host.environment, 'CURL_CA_BUNDLE') ??
      readEnvValue(host.environment, 'SSL_CERT_FILE');
    if (envCa) {
      args.push('-c', `http.${remote}.sslCAInfo=${resolveCheckoutPath(root, envCa)}`);
      envCaForwarded = true;
    }
  }

  if (caPath && isLocalScope(caPath.scope)) {
    args.push('-c', `http.${remote}.sslCAPath=${resolveCheckoutPath(root, caPath.value)}`);
  }

  if (backend && isLocalScope(backend.scope)) {
    const lower = backend.value.toLowerCase();
    if (lower === 'openssl' || lower === 'schannel') args.push('-c', `http.sslBackend=${lower}`);
  }

  if (schannelCa && isLocalScope(schannelCa.scope)) {
    const lower = schannelCa.value.toLowerCase();
    if (lower === 'true' || lower === 'false')
      args.push('-c', `http.schannelUseSSLCAInfo=${lower}`);
  } else if (
    host.platform === 'win32' &&
    (gitSslCaInfo !== null || envCaForwarded) &&
    !schannelCa &&
    backend?.value.toLowerCase() !== 'openssl'
  ) {
    args.push('-c', 'http.schannelUseSSLCAInfo=true');
  }

  return { args, extraEnv };
}

function runLsRemote(
  git: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly ok: boolean; readonly stdout: string }> {
  return new Promise((done) => {
    execFile(
      git,
      args,
      { cwd, env, timeout: 5000, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        done({ ok: !error, stdout });
      },
    );
  });
}

async function remoteMain(
  host: Host,
  root: string,
  remote: string,
  isHttpsPush: boolean,
): Promise<{ readonly tip: string | null; readonly failed: boolean }> {
  const local = isAbsolute(remote);
  if (!local && !isHttpsPush) return { tip: null, failed: false };
  let home: string | undefined;
  try {
    home = disposableFolder('temrax-records-home', host.home);
    const git = gitExecutable(host, parseOptions([], {}));
    let args: string[];
    let baseEnv: NodeJS.ProcessEnv;
    if (local) {
      args = ['ls-remote', '--refs', '--', remote, 'refs/heads/main'];
      baseEnv = {
        ...transportEnvironment(home),
        GIT_ALLOW_PROTOCOL: 'file',
        GIT_CEILING_DIRECTORIES: home,
      };
    } else {
      const pushEnv = pushTransportEnvironment(host.environment, 'https');
      const configEnv: NodeJS.ProcessEnv = {
        ...pushEnv,
        ...(hasEnv(pushEnv, 'HOME') ? {} : { HOME: host.home }),
        ...(hasEnv(pushEnv, 'USERPROFILE') ? {} : { USERPROFILE: host.home }),
      };
      const tls = tlsSettings(host, git, root, configEnv, remote);
      args = [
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
        ...tls.args,
        'ls-remote',
        '--refs',
        '--',
        remote,
        'refs/heads/main',
      ];
      baseEnv = {
        ...configEnv,
        ...tls.extraEnv,
        GIT_CEILING_DIRECTORIES: home,
      };
    }
    const result = await runLsRemote(git, args, home, baseEnv);
    if (!result.ok) return { tip: null, failed: !local };
    const tip =
      /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\trefs\/heads\/main$/mu.exec(result.stdout)?.[1] ?? null;
    return { tip, failed: false };
  } catch {
    return { tip: null, failed: !local };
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
      : { tip: null, failed: false };
  if (check.tip && check.tip !== main)
    throw new CliRefusal('base_changed', baseBranchMessage('main'));
  return {
    checked: check.tip !== null,
    note: check.tip ? support : `${support} ${check.failed ? uncheckedInspect : uncheckedDefault}`,
  };
}
