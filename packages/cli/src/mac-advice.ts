// Advice only after a refusal. A marker never decides whether a command can run.
import type { Host } from './host.ts';

export type ClientHost = Pick<Host, 'platform' | 'environment'>;

export function deniedAccess(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

export function clientAdvice(host: ClientHost): string | null {
  if (host.platform !== 'darwin') return null;
  const { CODEX_SANDBOX, SANDBOX_RUNTIME } = host.environment;
  if (CODEX_SANDBOX !== 'seatbelt' && SANDBOX_RUNTIME !== '1') return null;
  return 'Your coding client runs this command in its sandbox, where Temrax cannot work. Nothing was changed. Run the same command outside the sandbox: ask the person for permission for this command only.';
}

export function macAdvice(host: ClientHost, cause: 'write' | 'read' | 'helper'): string {
  const reason = {
    write: 'Temrax cannot write to ~/.temrax.',
    read: 'Temrax cannot read the verification record.',
    helper: 'Temrax could not start the macOS helper.',
  }[cause];
  return (
    clientAdvice(host) ??
    `${reason} A coding client's sandbox may be blocking this command. If so, ask for permission to run only this command outside it.`
  );
}
