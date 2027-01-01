import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
// Same lossless text boundary as the core path contract; this native entry also runs standalone.
const isPathText = (value: unknown): value is string =>
  typeof value === 'string' && value.isWellFormed();

export interface CommandIO {
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly capture?: {
    output(channel: 'stdout' | 'stderr', bytes: Buffer): void;
    closed(): void;
    /** Detaches capture streams when the caller stops waiting without a confirmed end. */
    readonly detach?: AbortSignal;
  };
}

export function validateIO(command: CommandIO): void {
  if ((command.env !== undefined || command.input !== undefined) && !command.capture)
    throw new Error('stream-required');
  if (command.input !== undefined && !isPathText(command.input)) throw new Error('invalid-input');
  const names = new Set<string>();
  for (const [name, value] of Object.entries(command.env ?? {})) {
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      names.has(key) ||
      !isPathText(value) ||
      value.includes('\0')
    )
      throw new Error('invalid-environment');
    names.add(key);
  }
}

export function commandDigest(command: CommandIO, identity: readonly unknown[]): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...identity,
        Object.entries(command.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
        command.input ?? '',
        Boolean(command.capture),
      ]),
    )
    .digest('hex');
}

export function connectIO(child: ChildProcess, command: CommandIO): void {
  if (!command.capture) return;
  const { capture } = command;
  child.stdout!.on('error', () => {});
  child.stderr!.on('error', () => {});
  child.stdout!.on('data', (bytes: Buffer) => capture.output('stdout', bytes));
  child.stderr!.on('data', (bytes: Buffer) => capture.output('stderr', bytes));
  const detach = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.stdin?.destroy();
  };
  child.once('close', () => {
    capture.detach?.removeEventListener('abort', detach);
    capture.closed();
  });
  if (capture.detach !== undefined) {
    if (capture.detach.aborted) detach();
    else capture.detach.addEventListener('abort', detach, { once: true });
  }
  // A root may exit without reading its input. Its end still comes from the keeper.
  child.stdin!.on('error', () => {});
  child.stdin!.end(command.input ?? '', 'utf8');
}

/** The first bytes a child writes to its error output, kept for the cause of a failed launch. */
export function firstErrorBytes(child: ChildProcess, limit = 4096): () => Buffer {
  const seen: Buffer[] = [];
  let size = 0;
  child.stderr?.on('data', (bytes: Buffer) => {
    if (size >= limit) return;
    seen.push(bytes);
    size += bytes.length;
  });
  return () => Buffer.concat(seen).subarray(0, limit);
}

const environmentName = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Windows compares environment names without regard to case; Linux compares them exactly.
const nameKey = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);
/**
 * A job's own values over the caller's environment, one entry per name as this platform compares
 * names; inherited entries a supervised command cannot receive are left out.
 */
export function runEnvironment(extra: Readonly<Record<string, string>>): Record<string, string> {
  const environment: Record<string, string> = { ...extra };
  const seen = new Set(Object.keys(extra).map(nameKey));
  for (const [name, value] of Object.entries(process.env)) {
    const key = nameKey(name);
    if (
      value === undefined ||
      !environmentName.test(name) ||
      seen.has(key) ||
      !value.isWellFormed() ||
      value.includes('\0')
    )
      continue;
    seen.add(key);
    environment[name] = value;
  }
  return environment;
}
