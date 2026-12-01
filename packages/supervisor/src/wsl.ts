import { decodeWslResult } from './wsl-result.ts';
import { spawn } from 'node:child_process';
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
export function wslRequest(
  options: WslOptions,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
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
  return new Promise((resolve, reject) => {
    const child = spawn(
      options.executable,
      ['--distribution', options.distribution, '--exec', options.node, options.bridge],
      {
        windowsHide: true,
        stdio: 'pipe',
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
      },
    );
    const frames = new Frames();
    let terminal: Record<string, unknown> | undefined,
      failed = false;
    const stop = () => {
      if (!child.stdin.destroyed) child.stdin.write(frame({ id, type: 'cancel' }));
    };
    child.stdin.on('error', () => {
      failed = true;
    });
    child.on('error', () => {
      failed = true;
    });
    child.stderr.on('data', () => {
      failed = true;
    });
    child.stdout.on('data', (bytes: Buffer) => {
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
        stop();
      }
    });
    const timer = setTimeout(stop, 3600000);
    signal?.addEventListener('abort', stop, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      try {
        frames.end();
      } catch {
        failed = true;
      }
      if (failed || code !== 0 || !terminal || terminal.error) reject(new UnconfirmedEnd());
      else resolve(terminal.result);
    });
    child.stdin.write(requestBytes);
    if (signal?.aborted) stop();
  });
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
      const result = await wslRequest(
        options,
        { operation: 'run', command: { ...command, signal: undefined } },
        command.signal,
      );
      return decodeWslResult(result, options.slot);
    } finally {
      busy = false;
    }
  });
}
