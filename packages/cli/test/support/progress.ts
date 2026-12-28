// Shared helpers for outer non-terminal progress tests (V1.118).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import type { Host, Terminal } from '../../src/host.ts';

export const D = 'Delivering the change. This can take as long as the tests.\n';
export const D_STILL = 'Still delivering the change.\n';
export const V = 'Verifying the change. This can take as long as the tests.\n';
export const V_STILL = 'Still verifying the change.\n';
export const PERIOD_MS = 55_000;

export function recordingTerminal(): { terminal: Terminal; shown: string[]; asked: string[] } {
  const shown: string[] = [];
  const asked: string[] = [];
  return {
    shown,
    asked,
    terminal: {
      show: (text) => void shown.push(text),
      ask: async (question) => {
        asked.push(question);
        return null;
      },
    },
  };
}

/** Returns a Host with the `terminal` property genuinely omitted (`'terminal' in host === false`). */
export function withoutTerminal(host: Host): Host {
  const copy = { ...host };
  delete (copy as { terminal?: Host['terminal'] }).terminal;
  assert.equal('terminal' in copy, false);
  return copy;
}

export function deferred<T = void>(t?: TestContext) {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  t?.after(() => resolve(undefined as T));
  return { promise, resolve, reject };
}

/** Observes 55 s progress intervals independently of 1 s command-watch intervals. */
export function trackProgressTimers(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const originalSet = globalThis.setInterval;
  const originalClear = globalThis.clearInterval;
  const created: { handle: ReturnType<typeof setInterval>; unrefCalled: boolean }[] = [];
  const active = new Set<ReturnType<typeof setInterval>>();
  globalThis.setInterval = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    const handle = originalSet(callback, delay, ...args);
    if (delay === PERIOD_MS) {
      const record = { handle, unrefCalled: false };
      const origUnref = handle.unref.bind(handle);
      handle.unref = () => {
        record.unrefCalled = true;
        return origUnref();
      };
      created.push(record);
      active.add(handle);
    }
    return handle;
  }) as typeof setInterval;
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (handle !== undefined) active.delete(handle);
    return originalClear(handle);
  }) as typeof clearInterval;
  t.after(() => {
    globalThis.setInterval = originalSet;
    globalThis.clearInterval = originalClear;
  });
  return {
    created: () => created.length,
    active: () => active.size,
    allUnref: () => created.every((entry) => entry.unrefCalled),
  };
}

/** Hides every `gh` candidate path so typed `deliver` hits `missing_gh` on any machine. */
export function hideAllGh(t: TestContext, folder: string): void {
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      const path = String(args[0] ?? '');
      if (/(?:^|[\\/])gh(?:\.exe)?$/iu.test(path)) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  t.mock.method(process, 'cwd', () => folder);
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}
