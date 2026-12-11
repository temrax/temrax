import { decodeWslResult } from './wsl-result.ts';
import { spawn } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { win32, posix } from 'node:path';
import { isPathText } from '@temrax/core';
import { frame, Frames } from './frames.ts';
import { issueExecution, UnconfirmedEnd, refused } from './execution.ts';
import type { Execution } from './execution.ts';

export interface WslOptions {
  readonly executable: string;
  readonly distribution: string;
  readonly node: string;
  readonly bridge: string;
  readonly slot: string;
}
/** The times of one request: its own limit, the wait for a cancel to end it, the wait after a forced end. */
export interface WslTiming {
  readonly limitMs: number;
  readonly graceMs: number;
  readonly releaseMs: number;
}
export const WSL_TIMING: WslTiming = { limitMs: 3_600_000, graceMs: 5_000, releaseMs: 5_000 };

/** The `wsl.exe` child a request talks to; a seam for tests. */
export interface WslChild {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'close', listener: (code: number | null) => void): unknown;
  kill(): boolean;
  unref(): void;
}

/**
 * The bridge answered an error and its child then closed its pipes without a forced end: the
 * request's own end is confirmed, and it has no result. What the error means for a process the
 * bridge ran is the caller's to say (`run` reads it as an unconfirmed end).
 */
export class WslAnswerError extends Error {
  constructor() {
    super('wsl-answer-error');
    this.name = 'WslAnswerError';
  }
}

// An error after the request has settled has nothing left to change; it must not go unheard.
const ignore = (): void => undefined;

/**
 * One request over a started child. An abort or the request's own limit sends a cancel; when the
 * child has not ended within the grace period, it is ended. A forced end proves nothing about the
 * bridge's own process, so the request reports the end unconfirmed (`UnconfirmedEnd`), and a job
 * that waited on it keeps its replacement start blocked. When the child's pipes do not close after
 * the forced end either, they are released, so that no handle keeps this process alive. Every timer
 * and listener is cleared in every path: answered, cancelled, timed out, child exit.
 */
export function wslTransport(
  child: WslChild,
  requestBytes: Buffer,
  id: string,
  signal?: AbortSignal,
  timing: WslTiming = WSL_TIMING,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const frames = new Frames();
    let terminal: Record<string, unknown> | undefined,
      failed = false,
      forced = false,
      settled = false,
      limit: ReturnType<typeof setTimeout> | undefined,
      grace: ReturnType<typeof setTimeout> | undefined,
      release: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit);
      clearTimeout(grace);
      clearTimeout(release);
      signal?.removeEventListener('abort', cancel);
      // No listener of the request stays on the child or its pipes; errors go to a sink.
      child.stdout.removeListener('data', onData);
      child.stderr.removeListener('data', onStderr);
      child.stdin.removeListener('error', onFailure);
      child.removeListener('error', onFailure);
      child.removeListener('close', onClose);
      child.stdin.on('error', ignore);
      child.on('error', ignore);
      settle();
    };
    const forceEnd = () => {
      forced = true;
      child.kill();
      release = setTimeout(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(() => reject(new UnconfirmedEnd()));
      }, timing.releaseMs);
    };
    const cancel = () => {
      if (settled || grace !== undefined) return;
      if (!child.stdin.destroyed && !child.stdin.writableEnded)
        child.stdin.write(frame({ id, type: 'cancel' }));
      grace = setTimeout(forceEnd, timing.graceMs);
    };
    function onFailure(): void {
      failed = true;
    }
    function onStderr(): void {
      failed = true;
    }
    function onData(bytes: Buffer): void {
      try {
        for (const value of frames.push(bytes)) {
          const item = value as Record<string, unknown>;
          if (!item || item.id !== id || item.type !== 'terminal' || terminal)
            throw new Error('protocol-frame');
          terminal = item;
          child.stdin.end();
        }
      } catch {
        failed = true;
        cancel();
      }
    }
    function onClose(code: number | null): void {
      finish(() => {
        try {
          frames.end();
        } catch {
          failed = true;
        }
        if (forced || failed || !terminal) reject(new UnconfirmedEnd());
        else if (terminal.error) reject(new WslAnswerError());
        else if (code !== 0) reject(new UnconfirmedEnd());
        else resolve(terminal.result);
      });
    }
    child.stdin.on('error', onFailure);
    child.on('error', onFailure);
    child.stderr.on('data', onStderr);
    child.stdout.on('data', onData);
    limit = setTimeout(cancel, timing.limitMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.on('close', onClose);
    child.stdin.write(requestBytes);
    if (signal?.aborted) cancel();
  });
}

export function wslRequest(
  options: WslOptions,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  timing: WslTiming = WSL_TIMING,
): Promise<unknown> {
  if (
    process.platform !== 'win32' ||
    !win32.isAbsolute(options.executable) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.distribution) ||
    ![options.node, options.bridge, options.slot].every(
      (value) => isPathText(value) && posix.isAbsolute(value) && !value.includes('\0'),
    )
  )
    throw new Error('invalid-wsl-configuration');
  if (signal?.aborted) return Promise.reject(new Error('aborted-before-transport'));
  const id = randomUUID();
  const requestBytes = frame({ ...payload, id, type: 'request', slot: options.slot });
  let child: WslChild;
  try {
    child = spawn(
      options.executable,
      ['--distribution', options.distribution, '--exec', options.node, options.bridge],
      {
        windowsHide: true,
        stdio: 'pipe',
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      },
    );
  } catch (error) {
    return Promise.reject(error);
  }
  return wslTransport(child, requestBytes, id, signal, timing);
}
export function wslExecution(
  options: WslOptions,
  environment: Readonly<Record<string, string>> = {},
): Execution {
  let busy = false;
  return issueExecution(async (input) => {
    const command = { ...input, env: { ...input.env, ...environment } };
    if (busy) throw new UnconfirmedEnd();
    if (
      command.signal?.aborted ||
      (command.deadline !== undefined && Date.now() >= command.deadline)
    )
      return refused(command);
    busy = true;
    try {
      // An error the bridge answered for a run leaves that run's own end unproven.
      const result = await wslRequest(
        options,
        { operation: 'run', command: { ...command, signal: undefined } },
        command.signal,
      ).catch((error: unknown) => {
        throw error instanceof WslAnswerError ? new UnconfirmedEnd() : error;
      });
      return decodeWslResult(result, options.slot);
    } finally {
      busy = false;
    }
  });
}
