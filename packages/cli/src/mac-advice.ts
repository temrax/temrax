// Advice only after a refusal. A marker never decides whether a command can run.
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Host } from './host.ts';

export type ClientHost = Pick<Host, 'platform' | 'environment'>;

const SANDBOX_ADVICE =
  'Your coding client runs this command in its sandbox, where Temrax cannot work. Nothing was changed. Run the same command outside the sandbox: ask the person for permission for this command only.';

export const PARTIAL_SANDBOX_ADVICE =
  'Your coding client runs this command in its sandbox, where Temrax cannot work. Run the same command outside the sandbox: ask the person for permission for this command only.';

/** Only a refused process start counts. Git's own errors carry an exit status. */
export function windowsGitStartDenied(platform: NodeJS.Platform, error: unknown): boolean {
  if (platform !== 'win32' || !(error instanceof Error)) return false;
  if ('status' in error && typeof error.status === 'number') return false;
  return 'code' in error && (error.code === 'EPERM' || error.code === 'EACCES');
}

export function partialSetupSandboxAdvice(host: ClientHost, name: string, code: string): string {
  const suffix =
    clientAdvice(host) !== null
      ? PARTIAL_SANDBOX_ADVICE
      : "A coding client's sandbox may be blocking this command. If so, ask for permission to run only this command outside it.";
  return `Temrax could not write ${name} (${code}). What setup wrote before it stays. ${suffix}`;
}

export function isSandboxPlatform(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux';
}

export function deniedAccess(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EROFS';
}

export function isEmptyReadOnlyDirectory(folder: string): boolean {
  try {
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (stat.mode & 0o222) !== 0) return false;
    return readdirSync(folder).length === 0;
  } catch {
    return false;
  }
}

export function hasReadOnlyEmptyParent(root: string, relativePath: string): boolean {
  for (let at = relativePath.indexOf('/'); at > 0; at = relativePath.indexOf('/', at + 1)) {
    if (isEmptyReadOnlyDirectory(join(root, relativePath.slice(0, at)))) return true;
  }
  return false;
}

export function clientAdvice(host: ClientHost): string | null {
  const { CODEX_SANDBOX, CODEX_SANDBOX_NETWORK_DISABLED, SANDBOX_RUNTIME } = host.environment;
  if (host.platform === 'darwin') {
    if (CODEX_SANDBOX !== 'seatbelt' && SANDBOX_RUNTIME !== '1') return null;
    return SANDBOX_ADVICE;
  }
  if (host.platform === 'linux') {
    if (SANDBOX_RUNTIME !== '1' && CODEX_SANDBOX_NETWORK_DISABLED !== '1') return null;
    return SANDBOX_ADVICE;
  }
  return null;
}

export function macAdvice(
  host: ClientHost,
  cause: 'write' | 'read' | 'helper' | 'reports' | 'setup' | 'untracked',
): string {
  const reason = {
    write: 'Temrax cannot write to ~/.temrax.',
    read: 'Temrax cannot read the verification record.',
    helper: 'Temrax could not start the macOS helper.',
    reports: 'Temrax found a read-only empty .git folder beside ~/.temrax.',
    setup: 'Temrax could not write setup files into a read-only folder.',
    untracked: 'Temrax found read-only sandbox placeholder entries in the checkout.',
  }[cause];
  return (
    clientAdvice(host) ??
    `${reason} A coding client's sandbox may be blocking this command. If so, ask for permission to run only this command outside it.`
  );
}
