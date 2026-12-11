import { isAbsolute, posix, win32 } from 'node:path';
import { isPathText } from '@temrax/core';
import {
  nativeExecution,
  UnconfirmedEnd,
  wslExecution,
  wslRequest,
} from '@temrax/supervisor/execution';
import type { WslOptions } from '@temrax/supervisor/execution';
import type { ProcessCommand, ProcessLauncher } from '../providers/process.ts';
import type { ModelEvidence } from '../providers/codex-cli.ts';
import { nativeModelEvidence, sessionEvidence, THREAD } from './evidence.ts';
export type PathControls = Pick<ProcessCommand, 'signal' | 'deadline'>;
export class PathResolutionStopped extends Error {
  readonly reason: 'aborted' | 'deadline';
  constructor(reason: 'aborted' | 'deadline') {
    super('path-resolution-stopped');
    this.reason = reason;
  }
}
export function checkPathControls(controls: PathControls): void {
  if (controls.signal?.aborted) throw new PathResolutionStopped('aborted');
  if (controls.deadline !== undefined && Date.now() >= controls.deadline)
    throw new PathResolutionStopped('deadline');
}

// The longest wait one timer holds; a later deadline is waited for in steps of it.
const LONGEST_TIMER_MS = 2_147_483_647;

/**
 * Waits for a lookup under the job's controls. An abort or the deadline ends the wait at once with
 * `PathResolutionStopped`, also while the lookup's own reading is stalled; the lookup gets a signal
 * that fires then, so that its reading stops at its next step. A lookup that settles first gives its
 * own value or error.
 */
export async function withinPathControls<T>(
  controls: PathControls,
  lookup: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  checkPathControls(controls);
  const stop = new AbortController();
  let release = (): void => undefined;
  const halted = new Promise<never>((_resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = (reason: 'aborted' | 'deadline') => {
      release();
      stop.abort();
      reject(new PathResolutionStopped(reason));
    };
    const onAbort = () => end('aborted');
    const arm = (deadline: number) => {
      const left = deadline - Date.now();
      if (left <= 0) return end('deadline');
      timer = setTimeout(() => arm(deadline), Math.min(left, LONGEST_TIMER_MS));
    };
    release = () => {
      clearTimeout(timer);
      controls.signal?.removeEventListener('abort', onAbort);
    };
    controls.signal?.addEventListener('abort', onAbort, { once: true });
    if (controls.deadline !== undefined) arm(controls.deadline);
  });
  halted.catch(() => undefined);
  const running = lookup(stop.signal);
  running.catch(() => undefined);
  try {
    return await Promise.race([running, halted]);
  } finally {
    release();
  }
}
export interface Launcher {
  readonly launch: ProcessLauncher;
  readonly location: 'native' | 'wsl';
  readonly resolvePath: (path: string, controls?: PathControls) => Promise<string>;
  // The job's controls stop the lookup: a stopped lookup throws `PathResolutionStopped`.
  readonly modelEvidence: (
    thread: string,
    controls?: PathControls,
  ) => Promise<ModelEvidence | null>;
}
const bindings = new WeakMap<ProcessLauncher, Launcher>();
// Internal construction seam; not part of the package's public exports.
export function registerLauncher(binding: Launcher): Launcher {
  bindings.set(binding.launch, binding);
  return binding;
}

export const launcherBinding = (launch: ProcessLauncher): Launcher | undefined =>
  bindings.get(launch);
export function nativeLauncher(options: {
  readonly slot: string;
  readonly codexHome: string;
}): Launcher {
  if (
    ![options.slot, options.codexHome].every(
      (path) => isPathText(path) && isAbsolute(path) && !path.includes('\0'),
    )
  )
    throw new Error('invalid-launcher-path');
  const binding: Launcher = {
    location: 'native',
    resolvePath: async (path, controls = {}) => {
      checkPathControls(controls);
      return path;
    },
    launch: nativeExecution(options.slot, { CODEX_HOME: options.codexHome }),
    modelEvidence: async (thread, controls = {}) => {
      const evidence = await withinPathControls(controls, (signal) =>
        nativeModelEvidence(options.codexHome, thread, signal),
      );
      checkPathControls(controls);
      return evidence;
    },
  };
  return registerLauncher(binding);
}
export function wslLauncher(
  options: WslOptions & {
    readonly codexHome: string;
    // Internal seam for tests: the request that reads the session records.
    readonly request?: typeof wslRequest;
  },
): Launcher {
  const request = options.request ?? wslRequest;
  if (
    !isPathText(options.codexHome) ||
    !posix.isAbsolute(options.codexHome) ||
    options.codexHome.includes('\0')
  )
    throw new Error('invalid-launcher-path');
  const binding: Launcher = {
    location: 'wsl',
    async resolvePath(path, controls = {}) {
      checkPathControls(controls);
      if (!isPathText(path) || path.includes('\0')) throw new Error('invalid-path');
      // Ask the Windows parser for a UNC root before accepting a POSIX absolute path.
      const windowsRoot = win32.normalize(win32.parse(path).root);
      if (posix.isAbsolute(path) && !windowsRoot.startsWith('\\\\')) return path;
      return wslPath(options, path, controls);
    },
    launch: wslExecution(options, { CODEX_HOME: options.codexHome }),
    async modelEvidence(thread, controls = {}) {
      checkPathControls(controls);
      if (!THREAD.test(thread)) return null;
      // The controls' signal cancels the request; the wait ends with them at once.
      // An end the transport could not confirm stops the job (claim 9); an error the bridge
      // answered, or any other failure of the lookup, is no evidence.
      const records = await withinPathControls(controls, (signal) =>
        request(
          options,
          {
            operation: 'records',
            directory: posix.join(options.codexHome, 'sessions'),
            suffix: thread + '.jsonl',
          },
          signal,
        ).catch((error: unknown) => {
          if (error instanceof UnconfirmedEnd) throw error;
          return null;
        }),
      );
      checkPathControls(controls);
      return Array.isArray(records) && records.every((value) => typeof value === 'string')
        ? sessionEvidence(thread, records, 'posix')
        : null;
    },
  };
  return registerLauncher(binding);
}
// Resolve before constructing provider argv and permission tables; never rewrite their text.
export async function wslPath(
  options: WslOptions,
  path: string,
  controls: PathControls = {},
): Promise<string> {
  checkPathControls(controls);
  if (!isPathText(path) || !win32.isAbsolute(path) || path.includes('\0'))
    throw new Error('invalid-path');
  const execute = wslExecution(options);
  const convert = async (flag: string, value: string) => {
    checkPathControls(controls);
    const result = await execute({
      executable: '/usr/bin/wslpath',
      cwd: '/',
      args: ['-a', flag, value],
      env: { PATH: '/usr/bin:/bin' },
      input: '',
      signal: controls.signal,
      deadline: Math.min(Date.now() + 15000, controls.deadline ?? Infinity),
    });
    // Only a confirmed execution result may become an ordinary cancellation.
    if (result.aborted) throw new PathResolutionStopped('aborted');
    if (result.expired) throw new PathResolutionStopped('deadline');
    checkPathControls(controls);
    if (result.code !== 0 || !result.stdout.endsWith('\n'))
      throw new Error('path-conversion-failed');
    return result.stdout.slice(0, -1);
  };
  const linux = await convert('-u', win32.normalize(path)),
    roundtrip = await convert('-w', linux);
  const normalized = (value: string) =>
    win32.normalize(value).replace(/^[a-z]:/, (value) => value.toUpperCase());
  if (!isPathText(linux) || !posix.isAbsolute(linux) || normalized(roundtrip) !== normalized(path))
    throw new Error('lossy-path');
  return linux;
}
