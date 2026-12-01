import { UnconfirmedEnd } from './execution.ts';
import type { ExecutionResult } from './execution.ts';
import type { Ticket, State } from './windows/index.ts';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const exact = (value: Record<string, unknown>, names: string[]) =>
  Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name));
export function decodeWslResult(value: unknown, slot: string): ExecutionResult {
  const result = record(value),
    ticket = record(result.ticket),
    terminal = record(result.terminal),
    root = record(terminal.root);
  if (
    !exact(result, [
      'ticket',
      'terminal',
      'started',
      'code',
      'stdout',
      'stderr',
      'aborted',
      'expired',
      'confirmedEnd',
    ]) ||
    !exact(ticket, ['slot', 'generation', 'token']) ||
    ticket.slot !== slot ||
    !Number.isSafeInteger(ticket.generation) ||
    Number(ticket.generation) < 1 ||
    typeof ticket.token !== 'string' ||
    !uuid.test(ticket.token) ||
    !exact(terminal, ['state', 'root', 'exitCode', 'output', 'lostBytes']) ||
    terminal.state !== 'confirmed-end' ||
    terminal.output !== 'complete' ||
    terminal.lostBytes !== 0 ||
    !exact(root, ['pid', 'created']) ||
    !Number.isSafeInteger(root.pid) ||
    Number(root.pid) <= 0 ||
    typeof root.created !== 'string' ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9]+$/.test(root.created) ||
    !Number.isSafeInteger(terminal.exitCode) ||
    Number(terminal.exitCode) < 0 ||
    Number(terminal.exitCode) > 255 ||
    result.code !== terminal.exitCode ||
    result.started !== true ||
    result.confirmedEnd !== true ||
    typeof result.aborted !== 'boolean' ||
    typeof result.expired !== 'boolean'
  )
    throw new UnconfirmedEnd();
  const output = (value: unknown): string => {
    if (typeof value !== 'string') throw new UnconfirmedEnd();
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) throw new UnconfirmedEnd();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  try {
    return {
      ticket: ticket as unknown as Ticket,
      terminal: terminal as unknown as State,
      started: true,
      code: Number(result.code),
      stdout: output(result.stdout),
      stderr: output(result.stderr),
      aborted: result.aborted as boolean,
      expired: result.expired as boolean,
      confirmedEnd: true,
    };
  } catch {
    throw new UnconfirmedEnd();
  }
}
