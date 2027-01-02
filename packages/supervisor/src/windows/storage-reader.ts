// A command owns the worker. Only successful independent provisioning can start it.
// The reader shares its process, never a decision about a path.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { helperStore } from '../artifact.ts';
import { callCause, classifyHelper, type CallReport, HelperFailure } from '../helper.ts';

const timeoutMs = 15_000;
const digest = '137ffdf39a24706cd15027a88dcc6dbbef3ec4ef3bd08d96a34a92cbc8c5d90d';

interface Scope {
  reader?: Reader;
  closed?: boolean;
  failure?: HelperFailure;
}
const commands = new AsyncLocalStorage<Scope>();

// Only the call that actually timed out gets this signal. Later calls see the stored failure.
export class StorageTimeout extends HelperFailure {
  async retire(): Promise<void> {
    const scope = commands.getStore();
    const reader = scope?.reader;
    if (!scope || !reader || reader.failure?.record !== this.record) throw this;
    await reader.close();
    // Back to the independent bootstrap check. Only provisioning can start another reader.
    if (scope.reader !== reader || scope.closed) throw this;
    delete scope.reader;
  }
}

export async function withFolderChecks<T>(run: () => Promise<T>): Promise<T> {
  if (process.platform !== 'win32') return run();
  const outer = commands.getStore();
  if (outer && !outer.closed) return run();
  const scope: Scope = {};
  try {
    return await commands.run(scope, run);
  } finally {
    scope.closed = true;
    await scope.reader?.close();
  }
}

function unavailable(executable: string, report: CallReport, since: number) {
  const cause = callCause('storage-reader', executable, report);
  return classifyHelper({ ...cause, detail: cause.detail ?? 'storage reader unavailable' }, since);
}

function checkedSource() {
  const bytes = readFileSync(new URL('check-storage.py', import.meta.resolve('#windows-storage')));
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new Error('storage-reader-changed');
  return bytes.toString('utf8');
}

/** Called after the current stored interpreter and its full manifest passed provisioning. */
export function startStorageReader(executable: string, windows: string, user: string): void {
  const scope = commands.getStore();
  if (!scope || scope.closed) return;
  if (scope.failure) throw scope.failure;
  if (scope.reader) {
    if (scope.reader.executable !== executable) throw unavailable(executable, {}, Date.now());
    return;
  }
  const since = Date.now();
  try {
    scope.reader = new Reader(executable, windows, user);
  } catch (error) {
    throw (scope.failure = unavailable(executable, { error }, since));
  }
}

/** Whether this command shares a reader that a provisioned interpreter has not started yet. */
export function awaitsStorageReader(): boolean {
  const scope = commands.getStore();
  return scope !== undefined && !scope.closed && scope.reader === undefined;
}

/** Undefined only when the one-shot bootstrap checker still owns the request. */
export function storageCheck(
  folder: string,
  verb: 'check' | 'owner',
  windows: string,
): boolean | undefined {
  const scope = commands.getStore();
  if (scope?.failure) throw scope.failure;
  const reader = scope?.reader;
  if (!reader || scope.closed) return undefined;
  return reader.ask(verb, folder, windows);
}

class Reader {
  readonly executable: string;
  readonly windows: string;
  readonly store = helperStore();
  readonly worker: Worker;
  readonly exited: Promise<void>;
  number = 0;
  failure?: HelperFailure;

  constructor(executable: string, windows: string, user: string) {
    this.executable = executable;
    this.windows = windows;
    const path = import.meta.url.endsWith('.ts') ? './storage-worker.ts' : './storage-worker.js';
    this.worker = new Worker(new URL(path, import.meta.url), {
      workerData: { executable, source: checkedSource(), user, windows },
      execArgv: [],
      env: { SystemRoot: windows },
    });
    this.exited = new Promise((resolve) => this.worker.once('exit', () => resolve()));
    this.worker.on('error', (error) => {
      this.failure ??= unavailable(executable, { error }, Date.now());
    });
    this.worker.unref();
  }

  ask(verb: string, folder: string, windows: string): boolean {
    if (this.failure) throw this.failure;
    const since = Date.now();
    if (
      this.store !== helperStore() ||
      this.windows !== windows ||
      !folder.isWellFormed() ||
      folder.includes('\0') ||
      folder.length > 32767
    )
      return this.reject({}, since);
    const number = ++this.number;
    const line = number + ' ' + verb + ' ' + Buffer.from(folder, 'utf16le').toString('hex') + '\n';
    const ready = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    try {
      this.worker.postMessage({ number, line, ready, port: port2 }, [port2]);
      if (Atomics.wait(ready, 0, 0, timeoutMs) === 'timed-out') {
        this.failure = unavailable(this.executable, { stderr: 'storage check timed out' }, since);
        this.worker.postMessage(null);
        throw new StorageTimeout(this.failure.record);
      }
      const reply = receiveMessageOnPort(port1)?.message;
      if (typeof reply?.allowed === 'boolean') return reply.allowed;
      return this.reject(reply?.failure ?? {}, since);
    } finally {
      port1.close();
    }
  }

  reject(report: CallReport, since: number): never {
    this.failure = unavailable(this.executable, report, since);
    this.worker.postMessage(null);
    throw this.failure;
  }

  async close() {
    this.worker.ref();
    this.worker.postMessage(null);
    const timer = setTimeout(() => void this.worker.terminate(), timeoutMs);
    try {
      await this.exited;
    } finally {
      clearTimeout(timer);
    }
  }
}
