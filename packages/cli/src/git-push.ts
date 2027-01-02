// Isolated Git transport for single-user delivery to non-GitHub Git hosts (V1.196 Part B).
// Runs `ls-remote` and conditional `--force-with-lease` push from a disposable bare repository
// that borrows objects via `objects/info/alternates`, never reading the checkout's `.git/config`
// or running repository or global hooks.
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { whileChanging } from '@temrax/core';
import { disposableFolder } from '@temrax/supervisor/host';
import { isBranchName } from '@temrax/vcs-github';
import {
  commonDirectory,
  gitEnvironment,
  gitSettings,
  isAncestor,
  type GitRepository,
} from '@temrax/verify';
import { temraxCommand } from './cli-name.ts';
import type { Host } from './host.ts';
import { waitForNetwork, type NetworkWaitHost } from './network-wait.ts';
import { CliRefusal } from './outcome.ts';

const moduleFile = fileURLToPath(import.meta.url);
const noHooksPath = join(moduleFile, 'no-hooks');
const noGraftsPath = join(moduleFile, 'no-grafts');

/** One minute covers remote discovery, push, and confirmation without hanging interactively. */
const TRANSPORT_TIMEOUT_MS = 60_000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const GITHUB_SSH_ALIAS = /^github(?:\.com[._-].*|\.[^.]+|[_-].*)?$/iu;
const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/iu;
const SCP_HOST = /^[a-z0-9][a-z0-9._-]{0,251}[a-z0-9]$/iu;
const IPV6_HOST = /^\[[0-9a-f:]+\]$/iu;
const PATH_SEGMENT = /^[\p{L}\p{N}_.~-]+$/u;

export type PushProtocol = 'https' | 'ssh';

export interface PushOrigin {
  readonly url: string;
  readonly protocol: PushProtocol;
  readonly host: string;
  readonly port: string | null;
  readonly path: string;
  readonly displayHost: string;
}

export type ParsePushOriginResult =
  | { readonly kind: 'github' }
  | { readonly kind: 'push'; readonly origin: PushOrigin }
  | { readonly kind: 'refused'; readonly reason: 'credentials_in_url' | 'protocol_unsupported' };

export interface GitPushInvocation {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}

export interface GitPushResult {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Transport seam for tests. Production runs the validated `git` executable directly. */
export interface GitPushRunner {
  run(invocation: GitPushInvocation): Promise<GitPushResult>;
}

export interface RemoteBranchState {
  readonly target: string;
  readonly targetTip: string;
  readonly branchTip: string | null;
}

function isValidPort(port: string): boolean {
  if (!/^[1-9]\d{0,4}$/u.test(port)) return false;
  const parsed = Number(port);
  return parsed >= 1 && parsed <= 65535;
}

function normalizePath(rawPath: string): string | null {
  if (rawPath.startsWith('/') || rawPath.includes('//')) return null;
  const trimmed = rawPath.replace(/\/$/u, '').replace(/\.git$/u, '');
  if (!trimmed) return null;
  const segments = trimmed.split('/');
  if (
    segments.some(
      (part) => !PATH_SEGMENT.test(part) || part === '.' || part === '..' || part.startsWith('-'),
    )
  )
    return null;
  return trimmed;
}

function isGithubHost(host: string, isSsh: boolean): boolean {
  const lowered = host.toLowerCase().replace(/\.$/u, '');
  return (
    lowered === 'github.com' ||
    lowered === 'ssh.github.com' ||
    (isSsh && GITHUB_SSH_ALIAS.test(lowered))
  );
}

const SSH_CONFIG_MAX_BYTES = 256 * 1024;
const SSH_CONFIG_MAX_DEPTH = 5;
const SSH_CONFIG_MAX_FILES = 32;

function sshPatternMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&');
  const regex = new RegExp(`^${escaped.replaceAll('*', '.*').replaceAll('?', '.')}$`, 'iu');
  return regex.test(value);
}

function sshHostLineMatches(patterns: readonly string[], alias: string): boolean {
  let positive = false;
  for (const raw of patterns) {
    if (!raw) continue;
    if (raw.startsWith('!')) {
      if (sshPatternMatches(raw.slice(1), alias)) return false;
    } else if (sshPatternMatches(raw, alias)) {
      positive = true;
    }
  }
  return positive;
}

function tokenizeSshConfigLine(rawLine: string): string[] {
  // Strip comments outside quotes and split on whitespace or the keyword/argument `=` delimiter
  // (supporting `HostName github.com`, `HostName=github.com`, and `HostName = github.com`).
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let seenEquals = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === '#') break;
    if (!inQuotes && (ch === ' ' || ch === '\t')) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    if (
      !inQuotes &&
      ch === '=' &&
      !seenEquals &&
      (tokens.length === 0 || (tokens.length === 1 && current.length === 0))
    ) {
      seenEquals = true;
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function expandSshIncludeFiles(sshDir: string, pattern: string): string[] {
  const normalized = pattern.startsWith('~/')
    ? join(dirname(sshDir), pattern.slice(2))
    : isAbsolute(pattern)
      ? pattern
      : resolve(sshDir, pattern);
  if (!normalized.includes('*') && !normalized.includes('?')) return [normalized];
  const folder = dirname(normalized);
  const namePattern = basename(normalized);
  if (folder.includes('*') || folder.includes('?')) return [];
  try {
    return readdirSync(folder)
      .filter((entry) => sshPatternMatches(namePattern, entry))
      .sort()
      .map((entry) => join(folder, entry));
  } catch {
    return [];
  }
}

/**
 * Pure read-only resolver for `HostName` in `<home>/.ssh/config` (with bounded `Include` support).
 * Follows OpenSSH's first-match-wins semantics without invoking `ssh` or executing `Match exec`.
 */
export function resolveSshConfigHost(home: string, alias: string): string | null {
  if (!home || !alias || /[\x00-\x1f\x7f\s]/u.test(alias)) return null;
  const sshDir = join(home, '.ssh');
  const visited = new Set<string>();
  let filesRead = 0;

  const walk = (filePath: string, depth: number): string | null => {
    if (depth > SSH_CONFIG_MAX_DEPTH || filesRead >= SSH_CONFIG_MAX_FILES) return null;
    let real: string;
    let text: string;
    try {
      real = realpathSync.native(filePath);
      if (visited.has(real)) return null;
      const stats = statSync(real);
      if (!stats.isFile() || stats.size > SSH_CONFIG_MAX_BYTES) return null;
      visited.add(real);
      filesRead += 1;
      text = readFileSync(real, 'utf8');
    } catch {
      return null;
    }

    let active = true;
    for (const rawLine of text.split(/\r?\n/u)) {
      const tokens = tokenizeSshConfigLine(rawLine);
      if (tokens.length < 2) continue;
      const keyword = tokens[0]!.toLowerCase();
      const args = tokens.slice(1);
      if (keyword === 'host') {
        active = sshHostLineMatches(args, alias);
      } else if (keyword === 'match') {
        active = args.length === 1 && args[0]!.toLowerCase() === 'all';
      } else if (keyword === 'include' && active) {
        for (const inc of args) {
          for (const target of expandSshIncludeFiles(sshDir, inc)) {
            const found = walk(target, depth + 1);
            if (found !== null) return found;
          }
        }
      } else if (keyword === 'hostname' && active) {
        const value = args[0]!.replaceAll('%h', alias).toLowerCase().replace(/\.$/u, '');
        if (value) return value;
      }
    }
    return null;
  };

  return walk(join(sshDir, 'config'), 0);
}

/**
 * Classifies a single `remote.origin.url` without echoing credentials.
 * - Any `github.com` address, `ssh.github.com`, or SSH alias resolving to GitHub returns `github`
 *   (always stays on GitHub).
 * - Plain `https://` (optional username, never password), `ssh://` (optional username, never
 *   password), and SSH scp-like addresses for non-GitHub hosts return `push`.
 * - Embedded passwords and non-HTTPS/SSH transports (`http://`, `git://`, `file://`, `ext::`,
 *   local paths) return `refused`.
 */
export function parsePushOrigin(
  address: string,
  resolveSsh?: (alias: string) => string | null,
): ParsePushOriginResult {
  if (!address || address.startsWith('-') || /[\x00-\x1f\x7f\s\\?#]/u.test(address)) {
    // Keep malformed github.com / ssh.github.com URLs on the GitHub refusal path,
    // without misrouting lookalike non-GitHub hosts such as `notgithub.com`.
    if (
      /^(?:https?|ssh):\/\/(?:[^/@\s]+@)?(?:ssh\.)?github\.com(?:[:/?#]|$)|^(?:[^/@\s]+@)?(?:ssh\.)?github\.com:/iu.test(
        address,
      )
    )
      return { kind: 'github' };
    return { kind: 'refused', reason: 'protocol_unsupported' };
  }

  // Scheme-based URLs: https://, ssh://, http://, git://, file://, etc.
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(address);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const rest = address.slice(schemeMatch[0].length);
    const slash = rest.indexOf('/');
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const rawPath = slash < 0 ? '' : rest.slice(slash + 1);

    const atIndex = authority.lastIndexOf('@');
    const userInfo = atIndex >= 0 ? authority.slice(0, atIndex) : null;
    const hostPort = atIndex >= 0 ? authority.slice(atIndex + 1) : authority;
    if (userInfo !== null && userInfo.includes('@'))
      return { kind: 'refused', reason: 'protocol_unsupported' };

    let rawHost: string;
    let host: string;
    let port: string | null = null;
    if (hostPort.startsWith('[')) {
      const bracketEnd = hostPort.indexOf(']');
      if (bracketEnd < 0) return { kind: 'refused', reason: 'protocol_unsupported' };
      rawHost = hostPort.slice(0, bracketEnd + 1);
      host = rawHost.toLowerCase();
      if (!IPV6_HOST.test(host)) return { kind: 'refused', reason: 'protocol_unsupported' };
      const afterBracket = hostPort.slice(bracketEnd + 1);
      if (afterBracket.startsWith(':')) port = afterBracket.slice(1);
      else if (afterBracket !== '') return { kind: 'refused', reason: 'protocol_unsupported' };
    } else {
      const colon = hostPort.indexOf(':');
      if (colon >= 0) {
        rawHost = hostPort.slice(0, colon);
        host = rawHost.toLowerCase();
        port = hostPort.slice(colon + 1);
      } else {
        rawHost = hostPort;
        host = rawHost.toLowerCase();
      }
    }

    if (host && isGithubHost(host, scheme === 'ssh')) return { kind: 'github' };
    if (scheme === 'ssh' && rawHost && resolveSsh) {
      const resolved = resolveSsh(rawHost);
      if (resolved && isGithubHost(resolved, true)) return { kind: 'github' };
    }

    if (scheme !== 'https' && scheme !== 'ssh')
      return { kind: 'refused', reason: 'protocol_unsupported' };

    if (userInfo !== null) {
      if (!userInfo || userInfo.includes(':'))
        return { kind: 'refused', reason: 'credentials_in_url' };
    }
    if (port !== null && !isValidPort(port))
      return { kind: 'refused', reason: 'protocol_unsupported' };
    if (!IPV6_HOST.test(host) && !HOSTNAME.test(host))
      return { kind: 'refused', reason: 'protocol_unsupported' };

    const path = normalizePath(rawPath);
    if (!path) return { kind: 'refused', reason: 'protocol_unsupported' };

    return {
      kind: 'push',
      origin: {
        url: address,
        protocol: scheme,
        host,
        port,
        path,
        displayHost: port ? `${host}:${port}` : host,
      },
    };
  }

  // Reject local paths, Windows drive letters, and Git remote helpers (e.g. `ext::`, `fd::`).
  if (isAbsolute(address) || /^[a-z]:[\\/]/iu.test(address) || address.includes('::'))
    return { kind: 'refused', reason: 'protocol_unsupported' };

  // SSH scp-like form: [user@]host:path
  const scpMatch = /^(?:([^@/\s]+)@)?([^@/:\s]+):(.+)$/u.exec(address);
  if (!scpMatch) return { kind: 'refused', reason: 'protocol_unsupported' };
  const [, userInfo, rawHost, rawPath] = scpMatch;
  const host = rawHost!.toLowerCase();
  if (isGithubHost(host, true)) return { kind: 'github' };
  if (resolveSsh) {
    const resolved = resolveSsh(rawHost!);
    if (resolved && isGithubHost(resolved, true)) return { kind: 'github' };
  }
  if (userInfo !== undefined && userInfo.includes(':'))
    return { kind: 'refused', reason: 'credentials_in_url' };
  if (!SCP_HOST.test(host)) return { kind: 'refused', reason: 'protocol_unsupported' };
  const scpPath = rawPath!.startsWith('/') ? rawPath!.slice(1) : rawPath!;
  const path = normalizePath(scpPath);
  if (!path) return { kind: 'refused', reason: 'protocol_unsupported' };

  return {
    kind: 'push',
    origin: {
      url: address,
      protocol: 'ssh',
      host,
      port: null,
      path,
      displayHost: host,
    },
  };
}

/**
 * Transport environment for isolated Git remote operations.
 * Strips every inherited `GIT_*` variable while preserving the user's HOME, PATH, SSH agent,
 * proxy, and CA settings so user-level credential helpers and `~/.ssh/config` work without
 * interactive prompts or repository config.
 */
const OVERRIDDEN_PROMPT_VARS = new Set(['SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GCM_INTERACTIVE']);

function envValue(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const upper = name.toUpperCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(environment)) {
    if (key.toUpperCase() === upper) found = value;
  }
  return found;
}

const NON_OPENSSH_COMMAND = /(?:^|[/\\])(?:tortoise)?plink(?:\.exe)?(?:\s|$)/iu;

/**
 * Ensures OpenSSH runs with `-o BatchMode=yes` so `/dev/tty` prompts (host-key, password,
 * keyboard-interactive, key passphrase) never block delivery, while preserving a user's own
 * `GIT_SSH_COMMAND` or global/system `core.sshCommand` when configured.
 */
export function buildBatchSshCommand(userCommand: string | undefined): string {
  const trimmed = userCommand?.trim() ?? '';
  if (!trimmed) return 'ssh -o BatchMode=yes';
  if (
    /[\r\n\0;|&<>`]/u.test(trimmed) ||
    /(?:^|\s)--$/u.test(trimmed) ||
    /\bBatchMode\s*=/iu.test(trimmed) ||
    NON_OPENSSH_COMMAND.test(trimmed)
  ) {
    return trimmed;
  }
  return `${trimmed} -o BatchMode=yes`;
}

/**
 * Reads the user's configured SSH command from `GIT_SSH_COMMAND` or global/system Git config
 * inside the isolated disposable `room.git` (never reading the project checkout's `.git/config`).
 */
export function readUserSshCommand(
  git: string,
  room: string,
  env: NodeJS.ProcessEnv,
  userEnvironment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnv = envValue(userEnvironment, 'GIT_SSH_COMMAND')?.trim();
  if (fromEnv) return fromEnv;
  try {
    const out = execFileSync(
      git,
      ['-c', 'core.fsmonitor=false', '-C', room, 'config', '--get', 'core.sshCommand'],
      {
        cwd: room,
        env,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5_000,
      },
    ).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

export function pushTransportEnvironment(
  userEnvironment: Readonly<Record<string, string | undefined>>,
  protocol: PushProtocol,
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(userEnvironment).filter(([key]) => {
      const upper = key.toUpperCase();
      return !upper.startsWith('GIT_') && !OVERRIDDEN_PROMPT_VARS.has(upper);
    }),
  );
  return {
    ...inherited,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: protocol,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: noGraftsPath,
    GIT_NO_LAZY_FETCH: '1',
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
    SSH_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
    GCM_INTERACTIVE: 'never',
  };
}

/** CLI `-c` overrides that outrank global and system Git config on every transport call. */
export function pushTransportArgs(
  room: string,
  protocol: PushProtocol,
  subcommandArgs: readonly string[],
  sshCommand?: string,
): string[] {
  const effectiveSsh = protocol === 'ssh' ? (sshCommand ?? buildBatchSshCommand(undefined)) : null;
  return [
    '-c',
    `core.hooksPath=${noHooksPath}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.commitGraph=false',
    '-c',
    'core.askPass=',
    '-c',
    'protocol.allow=never',
    '-c',
    `protocol.${protocol}.allow=always`,
    '-c',
    'credential.interactive=never',
    ...(effectiveSsh !== null
      ? [
          '-c',
          `core.sshCommand=${effectiveSsh}`,
          ...(effectiveSsh === 'ssh -o BatchMode=yes' ? ['-c', 'ssh.variant=ssh'] : []),
        ]
      : []),
    '-c',
    'push.followTags=false',
    '-c',
    'push.gpgSign=false',
    '-c',
    'push.recurseSubmodules=no',
    '-c',
    'push.pushOption=',
    '-C',
    room,
    ...subcommandArgs,
  ];
}

const TRANSPORT_MAX_BUFFER = 16 * 1024 * 1024;
const WINDOWS_REMOVE_RETRIES = 5;
const WINDOWS_REMOVE_RETRY_MS = 50;
const TRANSIENT_REMOVE_CODES: ReadonlySet<string> = new Set([
  'EBUSY',
  'EPERM',
  'ENOTEMPTY',
  'EACCES',
]);

function terminateProcessTree(
  pid: number | undefined,
  env: NodeJS.ProcessEnv,
  fallbackKill: () => void,
): void {
  if (pid === undefined) {
    fallbackKill();
    return;
  }
  if (process.platform === 'win32') {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? process.env.SystemRoot;
    if (systemRoot) {
      try {
        execFileSync(
          join(systemRoot, 'System32', 'taskkill.exe'),
          ['/pid', String(pid), '/t', '/f'],
          {
            env: { SystemRoot: systemRoot },
            windowsHide: true,
            stdio: 'ignore',
            timeout: 5_000,
          },
        );
        return;
      } catch {
        // Fall through to killing the direct child when taskkill fails or the process already ended.
      }
    }
    fallbackKill();
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    fallbackKill();
  }
}

/**
 * Best-effort cleanup of a disposable transport folder. On Windows, brief kernel handle rundown
 * after stopping a Git/SSH child tree can transiently raise EPERM/EBUSY/ENOTEMPTY.
 */
export function removeDisposableFolder(folder: string): void {
  const retries = process.platform === 'win32' ? WINDOWS_REMOVE_RETRIES : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(folder, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (attempt < retries && typeof code === 'string' && TRANSIENT_REMOVE_CODES.has(code)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WINDOWS_REMOVE_RETRY_MS);
        continue;
      }
      if (typeof code === 'string' && TRANSIENT_REMOVE_CODES.has(code)) return;
      throw error;
    }
  }
}

/** Default production runner invoking the validated `git` executable with closed stdin. */
export function gitPushCommand(git: string): GitPushRunner {
  return {
    run(invocation) {
      return new Promise((resolve) => {
        const child = spawn(git, invocation.args, {
          cwd: invocation.cwd,
          env: invocation.env,
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let aborted = false;
        let settled = false;

        const stopTree = () => {
          if (aborted) return;
          aborted = true;
          terminateProcessTree(child.pid, invocation.env, () => {
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited.
            }
          });
        };

        const finish = (exit: number | null) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolve({
            exit,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
          });
        };

        const timer =
          invocation.timeoutMs > 0 ? setTimeout(stopTree, invocation.timeoutMs) : undefined;

        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length;
          if (stdoutBytes > TRANSPORT_MAX_BUFFER) {
            stopTree();
            return;
          }
          stdoutChunks.push(chunk);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBytes += chunk.length;
          if (stderrBytes > TRANSPORT_MAX_BUFFER) {
            stopTree();
            return;
          }
          stderrChunks.push(chunk);
        });
        child.on('error', () => finish(null));
        child.on('close', (code, signal) => {
          finish(aborted || signal !== null || typeof code !== 'number' ? null : code);
        });
        child.stdin?.on('error', () => undefined);
        child.stdin?.end();
      });
    },
  };
}

/**
 * Runs `action` with a disposable bare repository (`room.git`) that borrows objects from the
 * checkout's common Git directory via `objects/info/alternates`. The project checkout's
 * `.git/config` and hooks are never entered.
 */
export async function withBareRoom<T>(
  host: Pick<Host, 'home'>,
  repo: GitRepository,
  objectFormat: 'sha1' | 'sha256',
  action: (room: string) => Promise<T>,
): Promise<T> {
  const common = await commonDirectory(repo);
  const objectsDir = join(common, 'objects').replaceAll('\\', '/');
  if (/[\r\n\0]/u.test(objectsDir) || objectsDir.startsWith('#') || objectsDir.startsWith('"'))
    throw new CliRefusal('checkout_refused', 'Cannot prepare isolated Git transport room.');
  const parent = disposableFolder('temrax-merge', host.home);
  const room = join(parent, 'room.git');
  try {
    const rel = relative(realpathSync.native(repo.repository), realpathSync.native(parent));
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel)))
      throw new CliRefusal('checkout_refused', 'Cannot prepare isolated Git transport room.');
    mkdirSync(room, { recursive: true });
    execFileSync(
      repo.git,
      [
        ...gitSettings,
        'init',
        '--bare',
        '--quiet',
        ...(objectFormat === 'sha256' ? ['--object-format=sha256'] : []),
        '--',
        room,
      ],
      {
        cwd: parent,
        env: gitEnvironment(),
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
        timeout: 15_000,
      },
    );
    mkdirSync(join(room, 'objects', 'info'), { recursive: true });
    writeFileSync(join(room, 'objects', 'info', 'alternates'), `${objectsDir}\n`, 'utf8');
    return await action(room);
  } finally {
    removeDisposableFolder(parent);
  }
}

const AUTH_FAILURE =
  /(?:\b(?:authentication failed|permission denied|could not read username|could not read password|terminal prompts disabled|user interactivity has been disabled|unable to get password|access denied|http basic: access denied|the requested url returned error:\s*(?:401|403))\b|\((?:[^()\r\n]*,)?publickey(?:,[^()\r\n]*)?\))/iu;

const STALE_BASE_FAILURE =
  /\b(?:stale info|remote ref updated since checkout|incorrect old value provided|wrong old oid|expected old oid|fetch first|non-fast-forward|cannot lock ref[^\r\n]*\bis at\b[^\r\n]*\bexpected\b)\b/iu;

const PROTECTED_FAILURE =
  /\b(?:protected branch|not allowed to push|not allowed to force push|pre-receive hook declined|hook declined|branch protection|branch restriction|cannot push to protected|push rule|push declined|repository rule violations)\b/iu;

const REF_UPDATE_RACE_SIGNAL =
  /\b(?:(?:failed|unable|cannot)\s+to\s+(?:update|lock)\s+ref|failed\s+to\s+lock|unable\s+to\s+lock|lock\s+failed|reference\s+update|ref\s+update|atomic\s+push\s+failed|transaction\s+(?:aborted|failed|rejected)|concurrent\s+(?:push|update|modification)|reference\s+already\s+exists)\b/iu;

const WRITE_ACCESS_REFUSAL =
  /\b(?:write\s+access|not\s+granted|read[- ]only|forbidden|unauthorized|not\s+authorized|no\s+permission|insufficient\s+permissions?|access\s+to\s+(?:this\s+)?repository)\b/iu;

/** Removes remote addresses, repository URLs and transport host names so names cannot match error phrases. */
function withoutRemoteAddresses(output: string): string {
  return output
    .replace(/^(?:To|From)\s+\S+.*$/gmu, '')
    .replace(/\b(?:https?|ssh):\/\/[^\s'"<>]+/giu, '')
    .replace(/\b[a-z0-9._-]+@[a-z0-9._-]+:[^\s'"<>]*/giu, '')
    .replace(/(?:Could not|Couldn't) resolve (?:hostname|host|proxy)(?::\s+\S+|\s+\S+)/giu, '')
    .replace(
      /\b(?:Failed to connect to|Could not connect to(?:\s+proxy)?)\s+\S+(?:\s+port\s+\d+)?/giu,
      '',
    );
}

export function isAuthError(output: string): boolean {
  return AUTH_FAILURE.test(withoutRemoteAddresses(output));
}

export type PushFailureKind = 'stale_base' | 'branch_protected' | 'auth_required' | 'push_failed';

export type PushFailureReason = 'protected' | 'hook_refused' | 'not_allowed' | 'unknown';

const PUSH_HOOK_REFUSED =
  /\b(?:pre-receive|update\s+hook|receive\s+hook|hook\s+failed|declined\s+by\s+hook|remote\s+rejected[^\r\n]*hook)\b/iu;

const PUSH_PROTECTED_RULE =
  /\b(?:ruleset|rule\s+violation|cannot\s+push\s+to|refuses?\s+direct\s+push|protected\s+ref)\b/iu;

/** Classifies a failed push from Git's output without exposing raw server text or URLs. */
export function classifyPushFailure(output: string): PushFailureKind {
  const sanitized = withoutRemoteAddresses(output);
  const gitLines = sanitized.match(/^(?:fatal|error):.*$/gmu)?.join('\n') ?? '';
  if (gitLines && AUTH_FAILURE.test(gitLines)) return 'auth_required';
  if (STALE_BASE_FAILURE.test(sanitized)) return 'stale_base';
  if (PROTECTED_FAILURE.test(sanitized)) return 'branch_protected';
  if (AUTH_FAILURE.test(sanitized)) return 'auth_required';
  return 'push_failed';
}

/**
 * Classifies a `push_failed` rejection into a closed, sanitized reason word without exposing raw
 * Git output or URLs. Never returns `moved` because a confirmed move is already `stale_base`.
 */
export function classifyPushFailureReason(output: string): PushFailureReason {
  const sanitized = withoutRemoteAddresses(output);
  if (WRITE_ACCESS_REFUSAL.test(sanitized)) return 'not_allowed';
  if (PUSH_HOOK_REFUSED.test(sanitized)) return 'hook_refused';
  if (PUSH_PROTECTED_RULE.test(sanitized)) return 'protected';
  return 'unknown';
}

/**
 * Parses `git ls-remote --symref -- <url> HEAD refs/heads/<branch>` output strictly.
 * Returns `null` when the output is malformed, ambiguous, or missing `HEAD`.
 */
export function parseLsRemoteBranchState(
  stdout: string,
  branch: string,
): RemoteBranchState | 'branch_unsupported' | null {
  const branchRef = `refs/heads/${branch}`;
  let target: string | null = null;
  let targetTip: string | null = null;
  let branchTip: string | null = null;
  let seenSymref = 0;
  let seenHead = 0;
  let seenBranch = 0;

  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const symrefMatch = /^ref:\s+refs\/heads\/([^\t\r\n]+)\tHEAD$/u.exec(rawLine);
    if (symrefMatch) {
      seenSymref += 1;
      target = symrefMatch[1]!;
      continue;
    }
    const refMatch = /^([0-9a-f]{40}|[0-9a-f]{64})\t([^\t\r\n]+)$/u.exec(rawLine);
    if (!refMatch) return null;
    const [, oid, ref] = refMatch;
    if (ref === 'HEAD') {
      seenHead += 1;
      targetTip = oid!;
    } else if (ref === branchRef) {
      seenBranch += 1;
      branchTip = oid!;
    }
  }

  if (seenSymref !== 1 || target === null || seenHead !== 1 || targetTip === null) return null;
  if (!isBranchName(target)) return 'branch_unsupported';
  if (seenBranch > 1) return null;
  if (branch === target && branchTip !== null && branchTip !== targetTip) return null;
  return { target, targetTip, branchTip };
}

/** Parses `git ls-remote -- <url> refs/heads/<target>` and returns the unique OID or `null`. */
export function parseExactRefTip(stdout: string, target: string): string | null {
  const wanted = `refs/heads/${target}`;
  let tip: string | null = null;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    if (!rawLine) continue;
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\t([^\t\r\n]+)$/u.exec(rawLine);
    if (!match) return null;
    if (match[2] !== wanted) continue;
    if (tip !== null) return null;
    tip = match[1]!;
  }
  return tip;
}

const CERTIFICATE_NAME_MISMATCH =
  /\b(?:SEC_E_WRONG_PRINCIPAL|CERT_E_CN_NO_MATCH|0x80090322|0x800b010f|no alternative certificate subject name matches|does not match target host ?name|owner does not match host ?name|certificate subject name mismatch|hostname mismatch)\b/iu;
const CERTIFICATE_TOO_EARLY =
  /\b(?:certificate is not yet valid|certificate activation date not yet reached)\b/iu;
const CERTIFICATE_EXPIRED =
  /\b(?:SEC_E_CERT_EXPIRED|0x80090328|certificate (?:has )?expired|certificate expiration date has passed)\b/iu;
const CERTIFICATE_TIME_INVALID = /\b(?:CERT_TRUST_IS_NOT_TIME_VALID|CERT_E_EXPIRED|0x800b0101)\b/iu;
const UNTRUSTED_CHAIN =
  /\b(?:SEC_E_UNTRUSTED_ROOT|CERT_E_UNTRUSTEDROOT|CERT_TRUST_IS_UNTRUSTED_ROOT|CERT_TRUST_IS_PARTIAL_CHAIN|0x80090325|0x800b0109|unable to get (?:local )?issuer certificate|unable to verify the first certificate|self[ -]signed certificate|certificate is not trusted|certificate signer not trusted|server certificate verification failed|certificate verify failed|invalid certificate chain)\b/iu;
const PROXY_SIGN_IN =
  /\b(?:CONNECT tunnel failed, response|The requested URL returned error:|HTTP(?: code|\/\d(?:\.\d)?)?) 407\b/iu;

function normalizeHostName(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.$/u, '');
}

/** Extracts transport error text from Git's own HTTPS lines, ignoring remote and helper output. */
function httpsTransportDetail(stderr: string): string {
  const lines: string[] = [];
  for (const rawLine of stderr.split(/\r?\n/u)) {
    const access = /^(?:fatal|error): unable to access '[^'\r\n]*': (.+)$/iu.exec(rawLine);
    if (access) {
      lines.push(access[1]!);
      continue;
    }
    const rpc = /^error: RPC failed; (?:curl \d+ )?(.+)$/iu.exec(rawLine);
    if (rpc) lines.push(rpc[1]!);
  }
  return lines.join('\n');
}

const CURL_UNRESOLVED =
  /^(?:Could not|Couldn't) resolve (host|proxy)(?::\s+['"]?([^\s;'"]+)['"]?(?:[\s;].*)?|\s+['"]([^'"\r\n]+)['"](?:[\s;].*)?|\b.*)$/iu;

function unresolvedHost(origin: PushOrigin, detail: string): 'origin' | 'other' | null {
  const expected = normalizeHostName(origin.host);
  let sawOther = false;
  if (origin.protocol === 'ssh') {
    for (const rawLine of detail.split(/\r?\n/u)) {
      const match =
        /^(?:[^\s]*[/\\])?ssh(?:\.exe)?:\s+Could not resolve hostname\s+(.+?):\s+\S/iu.exec(
          rawLine.trim(),
        );
      if (!match) continue;
      if (normalizeHostName(match[1]!) === expected) return 'origin';
      sawOther = true;
    }
    return sawOther ? 'other' : null;
  }
  for (const rawLine of detail.split(/\r?\n/u)) {
    const match = CURL_UNRESOLVED.exec(rawLine.trim());
    if (!match) continue;
    const resolvedName = match[2] ?? match[3];
    if (
      match[1]!.toLowerCase() === 'host' &&
      resolvedName !== undefined &&
      normalizeHostName(resolvedName) === expected
    )
      return 'origin';
    sawOther = true;
  }
  return sawOther ? 'other' : null;
}

function certificateAdvice(detail: string, host: string): string | undefined {
  const certDetail = detail
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !/^(?:Failed to connect to|Could not connect to|error setting certificate)\b/iu.test(
          line.trim(),
        ),
    )
    .join('\n')
    .replace(/\b(?:CAfile|CApath|CRLfile):\s+\S+/giu, '');
  if (!certDetail) return undefined;
  if (CERTIFICATE_NAME_MISMATCH.test(certDetail))
    return `The certificate does not match ${host}. Check the host name in the remote URL.`;
  if (CERTIFICATE_TOO_EARLY.test(certDetail))
    return `The certificate for ${host} is not yet valid. Check your clock and the certificate dates.`;
  if (CERTIFICATE_EXPIRED.test(certDetail))
    return `The certificate for ${host} has expired. Check your clock and the certificate dates.`;
  if (CERTIFICATE_TIME_INVALID.test(certDetail))
    return `The certificate for ${host} has expired or is not yet valid. Check your clock and the certificate dates.`;
  if (!UNTRUSTED_CHAIN.test(certDetail)) return undefined;
  const config = `git config --global http."https://${host}/"`;
  const windows = /\bschannel:|\bSEC_E_/iu.test(certDetail)
    ? ` On Windows with Schannel, also run ${config}.sslBackend openssl.`
    : '';
  return `Git does not trust the certificate for ${host}. Temrax does not turn off certificate checks. If your company issued the certificate, use its CA file with ${config}.sslCAInfo <file>. A --global setting counts for all your projects on ${host}.${windows}`;
}

/** Diagnose Git's own text. Only the parsed origin supplies display text. */
function connectionAdvice(origin: PushOrigin, stderr: string): string | undefined {
  const host = origin.displayHost;
  if (origin.protocol === 'ssh') {
    const detail = stderr.replace(/^remote:.*$/gmu, '');
    if (unresolvedHost(origin, detail) === 'origin')
      return `Git could not resolve the host name ${host}. Check the remote URL and your DNS settings.`;
    return undefined;
  }
  const detail = httpsTransportDetail(stderr);
  if (!detail) return undefined;
  const dns = unresolvedHost(origin, detail);
  if (dns === 'origin')
    return `Git could not resolve the host name ${host}. Check the remote URL and your DNS settings.`;
  if (dns === 'other') return undefined;
  if (PROXY_SIGN_IN.test(detail))
    return `The proxy requires sign-in to reach ${host} (HTTP 407). Check your proxy credentials in HTTPS_PROXY or ~/.gitconfig.`;
  return certificateAdvice(detail, host);
}

export function remoteFailure(origin: PushOrigin, result: GitPushResult): CliRefusal {
  const deliver = temraxCommand('deliver');
  if (isAuthError(`${result.stdout}\n${result.stderr}`)) {
    return new CliRefusal(
      'auth_required',
      `Git could not sign in to ${origin.displayHost} non-interactively. Sign in with your Git credential helper or SSH agent, then run "${deliver}" again.`,
    );
  }
  const advice = connectionAdvice(origin, result.stderr);
  if (advice) return new CliRefusal('remote_unavailable', advice);
  return new CliRefusal(
    'remote_unavailable',
    `Cannot reach ${origin.displayHost} over Git. Check your network connection and repository access, then run "${deliver}" again.`,
  );
}

/** Discovers the remote default branch, its exact tip, and whether `branch` is pushed. */
export async function inspectRemoteBranches(
  host: Pick<Host, 'home' | 'environment' | 'gitPush'> & NetworkWaitHost,
  repo: GitRepository,
  origin: PushOrigin,
  branch: string,
  objectFormat: 'sha1' | 'sha256',
): Promise<RemoteBranchState> {
  const runner = host.gitPush?.(repo.git) ?? gitPushCommand(repo.git);
  const env = pushTransportEnvironment(host.environment, origin.protocol);
  const result = await withBareRoom(host, repo, objectFormat, (room) => {
    const sshCommand =
      origin.protocol === 'ssh'
        ? buildBatchSshCommand(readUserSshCommand(repo.git, room, env, host.environment))
        : undefined;
    return waitForNetwork(host, origin.host, TRANSPORT_TIMEOUT_MS / 1_000, () =>
      runner.run({
        args: pushTransportArgs(
          room,
          origin.protocol,
          ['ls-remote', '--symref', '--', origin.url, 'HEAD', `refs/heads/${branch}`],
          sshCommand,
        ),
        cwd: room,
        env,
        timeoutMs: TRANSPORT_TIMEOUT_MS,
      }),
    );
  });
  if (result.exit !== 0) throw remoteFailure(origin, result);
  const parsed = parseLsRemoteBranchState(result.stdout, branch);
  if (parsed === 'branch_unsupported') {
    throw new CliRefusal(
      'branch_unsupported',
      'Temrax accepts a default branch name of ASCII letters, digits, ".", "_", "-" and "/".',
    );
  }
  if (parsed === null) {
    throw new CliRefusal(
      'remote_unavailable',
      `Could not determine the default branch on ${origin.displayHost}. Check that the remote repository has a default branch and try again.`,
    );
  }
  return parsed;
}

export type PorcelainPushStatus = 'updated' | 'up_to_date' | 'rejected' | 'unknown';

/**
 * Parses `git push --porcelain` output for `refs/heads/<target>`.
 * Requires an explicit update flag (` `, `+`, or `*`) for the target ref; rejects `!`,
 * treats `=` (`[up to date]`) as no update performed, and returns `unknown` on missing or
 * duplicate ref status lines.
 */
export function parsePorcelainPushStatus(stdout: string, target: string): PorcelainPushStatus {
  const wantedRef = `refs/heads/${target}`;
  let status: PorcelainPushStatus | null = null;
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const match = /^([ +\-*!=])\t([^\t\r\n]+)\t(.*)$/u.exec(rawLine);
    if (!match) continue;
    const [, flag, mapping] = match;
    if (flag === '!') return 'rejected';
    const colon = mapping!.lastIndexOf(':');
    const destination = colon >= 0 ? mapping!.slice(colon + 1) : mapping!;
    if (destination !== wantedRef) continue;
    if (status !== null) return 'unknown';
    if (flag === '=') status = 'up_to_date';
    else if (flag === ' ' || flag === '+' || flag === '*') status = 'updated';
    else status = 'unknown';
  }
  return status ?? 'unknown';
}

export type ConditionalPushOutcome =
  | { readonly outcome: 'confirmed' }
  | { readonly outcome: 'unconfirmed' }
  | {
      readonly outcome: 'refused';
      readonly kind: PushFailureKind;
      readonly reason?: PushFailureReason;
    };

/**
 * Executes a single conditional compare-and-swap push from `base` to `head` on `refs/heads/<target>`
 * inside an isolated bare `room.git`, then independently confirms the new remote tip via `ls-remote`.
 * Never retries a write.
 */
export async function pushConditionally(
  host: Pick<Host, 'home' | 'environment' | 'gitPush'> & NetworkWaitHost,
  repo: GitRepository,
  origin: PushOrigin,
  update: { readonly target: string; readonly base: string; readonly head: string },
): Promise<ConditionalPushOutcome> {
  if (!isBranchName(update.target) || !OBJECT_ID.test(update.base) || !OBJECT_ID.test(update.head))
    throw new CliRefusal('checkout_refused', 'Invalid remote target or commit identifier.');
  const runner = host.gitPush?.(repo.git) ?? gitPushCommand(repo.git);
  const env = pushTransportEnvironment(host.environment, origin.protocol);
  const objectFormat = update.head.length === 64 ? 'sha256' : 'sha1';

  return withBareRoom(host, repo, objectFormat, async (room) => {
    const sshCommand =
      origin.protocol === 'ssh'
        ? buildBatchSshCommand(readUserSshCommand(repo.git, room, env, host.environment))
        : undefined;
    const push = () =>
      runner.run({
        args: pushTransportArgs(
          room,
          origin.protocol,
          [
            'push',
            '--porcelain',
            '--no-verify',
            '--no-follow-tags',
            '--no-recurse-submodules',
            `--force-with-lease=refs/heads/${update.target}:${update.base}`,
            '--',
            origin.url,
            `${update.head}:refs/heads/${update.target}`,
          ],
          sshCommand,
        ),
        cwd: room,
        env,
        timeoutMs: TRANSPORT_TIMEOUT_MS,
      });
    const pushResult = await whileChanging(() =>
      waitForNetwork(host, origin.host, TRANSPORT_TIMEOUT_MS / 1_000, push),
    );
    const combined = `${pushResult.stdout}\n${pushResult.stderr}`;
    const porcelain = parsePorcelainPushStatus(pushResult.stdout, update.target);
    if (pushResult.exit !== 0 || porcelain === 'rejected') {
      const kind = classifyPushFailure(combined);
      if (porcelain === 'unknown' && kind === 'push_failed') {
        const advice = connectionAdvice(origin, pushResult.stderr);
        if (advice) throw new CliRefusal('push_failed', advice);
      }
      if (
        kind === 'push_failed' &&
        REF_UPDATE_RACE_SIGNAL.test(combined) &&
        !WRITE_ACCESS_REFUSAL.test(combined)
      ) {
        const moved = await targetTipMoved(host, runner, room, origin, update, env, sshCommand);
        if (moved) return { outcome: 'refused', kind: 'stale_base' };
      }
      return kind === 'push_failed'
        ? { outcome: 'refused', kind, reason: classifyPushFailureReason(combined) }
        : { outcome: 'refused', kind };
    }
    if (porcelain === 'up_to_date') {
      return { outcome: 'refused', kind: 'stale_base' };
    }
    if (porcelain !== 'updated') {
      return { outcome: 'unconfirmed' };
    }
    const confirmResult = await waitForNetwork(
      host,
      origin.host,
      TRANSPORT_TIMEOUT_MS / 1_000,
      () =>
        runner.run({
          args: pushTransportArgs(
            room,
            origin.protocol,
            ['ls-remote', '--symref', '--', origin.url, `refs/heads/${update.target}`, 'HEAD'],
            sshCommand,
          ),
          cwd: room,
          env,
          timeoutMs: TRANSPORT_TIMEOUT_MS,
        }),
    );
    if (confirmResult.exit !== 0) return { outcome: 'unconfirmed' };
    // Read the default branch and the exact ref from the same advertisement.
    const current = parseLsRemoteBranchState(confirmResult.stdout, update.target);
    if (
      !current ||
      current === 'branch_unsupported' ||
      current.target !== update.target ||
      current.targetTip !== update.head ||
      current.branchTip !== update.head
    )
      return { outcome: 'unconfirmed' };
    return { outcome: 'confirmed' };
  });
}

/**
 * Confirms via a single read-only `ls-remote` whether `refs/heads/<target>` moved to a commit
 * other than `update.base` (and other than `update.head`) after a failed conditional push.
 * Covers server-side race rejections whose text varies across Git hosts without ever guessing.
 */
async function targetTipMoved(
  host: NetworkWaitHost,
  runner: GitPushRunner,
  room: string,
  origin: PushOrigin,
  update: { readonly target: string; readonly base: string; readonly head: string },
  env: NodeJS.ProcessEnv,
  sshCommand: string | undefined,
): Promise<boolean> {
  const check = await waitForNetwork(host, origin.host, TRANSPORT_TIMEOUT_MS / 1_000, () =>
    runner.run({
      args: pushTransportArgs(
        room,
        origin.protocol,
        ['ls-remote', '--symref', '--', origin.url, `refs/heads/${update.target}`, 'HEAD'],
        sshCommand,
      ),
      cwd: room,
      env,
      timeoutMs: TRANSPORT_TIMEOUT_MS,
    }),
  );
  if (check.exit !== 0) return false;
  const current = parseLsRemoteBranchState(check.stdout, update.target);
  return (
    current !== null &&
    current !== 'branch_unsupported' &&
    current.target === update.target &&
    current.branchTip === current.targetTip &&
    current.targetTip !== update.base &&
    current.targetTip !== update.head
  );
}

/**
 * Atomically updates `trackingRef` from `oldValue` to `head` via `git update-ref --no-deref --stdin`
 * using `start` / `prepare` / `commit` so the symbolic-ref check executes while Git holds the
 * exclusive ref lock. If `trackingRef` is (or concurrently became) a symbolic ref — even one
 * resolving to `oldValue` — the transaction aborts cleanly without touching the ref.
 */
export async function updateNonSymrefAtomically(
  repo: GitRepository,
  trackingRef: string,
  head: string,
  oldValue: string,
): Promise<boolean> {
  if (
    !trackingRef.startsWith('refs/remotes/origin/') ||
    /[\s\0]/u.test(trackingRef) ||
    !OBJECT_ID.test(head) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oldValue)
  )
    return false;
  const runner = gitPushCommand(repo.git);
  const env = gitEnvironment();
  return new Promise((resolveDone) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(ok);
    };
    const child = spawn(
      repo.git,
      [
        '-C',
        repo.repository,
        ...gitSettings,
        'update-ref',
        '--no-deref',
        '-m',
        'temrax deliver',
        '--stdin',
      ],
      {
        cwd: repo.repository,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(false);
    }, 10_000);
    let stdout = '';
    let decided = false;
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/u);
      if (!decided && lines.includes('prepare: ok')) {
        decided = true;
        // Exclusive ref lock is held: verify under the lock that trackingRef is NOT a symref.
        void runner
          .run({
            args: ['-C', repo.repository, ...gitSettings, 'symbolic-ref', '--quiet', trackingRef],
            cwd: repo.repository,
            env,
            timeoutMs: 5_000,
          })
          .then((sym) => {
            const safeDirectRef = sym.exit === 1 && sym.stdout === '' && sym.stderr === '';
            child.stdin.write(safeDirectRef ? 'commit\n' : 'abort\n');
            child.stdin.end();
          })
          .catch(() => {
            child.stdin.write('abort\n');
            child.stdin.end();
          });
      }
    });
    child.on('error', () => finish(false));
    child.on('close', (code) => {
      const lines = stdout.split(/\r?\n/u);
      finish(code === 0 && lines.includes('commit: ok'));
    });
    child.stdin.write(`start\nupdate ${trackingRef} ${head} ${oldValue}\nprepare\n`);
  });
}

/**
 * Best-effort forward-only update of local `refs/remotes/origin/<target>` after a confirmed
 * direct push so immediate `temrax observe` and `temrax ui` see the delivery before `git fetch`.
 * Uses isolated Git settings and a lock-atomic `update-ref --no-deref --stdin` transaction
 * (`start` / `prepare` / locked `symbolic-ref` check / `commit` or `abort`); never moves
 * backwards, crosses divergence, follows or replaces a symbolic ref, or overwrites a non-commit
 * ref. Never throws.
 */
export async function advanceOriginTrackingRef(
  repo: GitRepository,
  target: string,
  head: string,
): Promise<boolean> {
  try {
    if (!isBranchName(target) || !OBJECT_ID.test(head)) return false;
    const trackingRef = `refs/remotes/origin/${target}`;
    const runner = gitPushCommand(repo.git);
    const env = gitEnvironment();
    const runIsolated = (args: readonly string[]) =>
      runner.run({
        args: ['-C', repo.repository, ...gitSettings, ...args],
        cwd: repo.repository,
        env,
        timeoutMs: 10_000,
      });

    const headCheck = await runIsolated([
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${head}^{commit}`,
    ]);
    if (headCheck.exit !== 0 || headCheck.stdout.trim() !== head) return false;

    // Fast-path check before reading current OID; re-verified atomically under the ref lock below.
    const symCheck = await runIsolated(['symbolic-ref', '--quiet', trackingRef]);
    if (symCheck.exit === 0) return false;

    const currentCheck = await runIsolated(['show-ref', '--verify', '--hash', trackingRef]);
    let oldValue: string;
    if (currentCheck.exit === 0) {
      const current = currentCheck.stdout.trim();
      if (!OBJECT_ID.test(current)) return false;
      if (current === head) return true;
      const currentCommit = await runIsolated([
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${current}^{commit}`,
      ]);
      if (currentCommit.exit !== 0 || currentCommit.stdout.trim() !== current) return false;
      if (!(await isAncestor(repo, current, head))) return false;
      oldValue = current;
    } else {
      // Absent ref: atomic zero-OID oldvalue ensures prepare refuses if anything already exists.
      oldValue = '0'.repeat(head.length);
    }

    return await whileChanging(() => updateNonSymrefAtomically(repo, trackingRef, head, oldValue));
  } catch {
    return false;
  }
}
