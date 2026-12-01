import { isAbsolute, posix, win32 } from 'node:path';
import { isPathText } from '@temrax/core';
import { nativeExecution, wslExecution, wslRequest } from '@temrax/supervisor/execution';
import type { WslOptions } from '@temrax/supervisor/execution';
import type { ProcessLauncher } from '../providers/process.ts';
import type { ModelEvidence } from '../providers/codex-cli.ts';
import { nativeModelEvidence, sessionEvidence, THREAD } from './evidence.ts';
export interface Launcher {
  readonly launch: ProcessLauncher;
  readonly location: 'native' | 'wsl';
  readonly resolvePath: (path: string) => Promise<string>;
  readonly modelEvidence: (thread: string) => Promise<ModelEvidence | null>;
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
    resolvePath: async (path) => path,
    launch: nativeExecution(options.slot, { CODEX_HOME: options.codexHome }),
    modelEvidence: (thread) => nativeModelEvidence(options.codexHome, thread),
  };
  return registerLauncher(binding);
}
export function wslLauncher(options: WslOptions & { readonly codexHome: string }): Launcher {
  if (
    !isPathText(options.codexHome) ||
    !posix.isAbsolute(options.codexHome) ||
    options.codexHome.includes('\0')
  )
    throw new Error('invalid-launcher-path');
  const binding: Launcher = {
    location: 'wsl',
    async resolvePath(path) {
      if (!isPathText(path) || path.includes('\0')) throw new Error('invalid-path');
      if (posix.isAbsolute(path)) return path;
      return wslPath(options, path);
    },
    launch: wslExecution(options, { CODEX_HOME: options.codexHome }),
    async modelEvidence(thread) {
      if (!THREAD.test(thread)) return null;
      try {
        const records = await wslRequest(options, {
          operation: 'records',
          directory: posix.join(options.codexHome, 'sessions'),
          suffix: thread + '.jsonl',
        });
        return Array.isArray(records) && records.every((value) => typeof value === 'string')
          ? sessionEvidence(thread, records)
          : null;
      } catch {
        return null;
      }
    },
  };
  return registerLauncher(binding);
}
// Resolve before constructing provider argv and permission tables; never rewrite their text.
export async function wslPath(options: WslOptions, path: string): Promise<string> {
  if (!isPathText(path) || !win32.isAbsolute(path) || path.includes('\0'))
    throw new Error('invalid-path');
  const execute = wslExecution(options);
  const convert = async (flag: string, value: string) => {
    const result = await execute({
      executable: '/usr/bin/wslpath',
      cwd: '/',
      args: ['-a', flag, value],
      env: { PATH: '/usr/bin:/bin' },
      input: '',
      deadline: Date.now() + 15000,
    });
    if (result.code !== 0 || !result.stdout.endsWith('\n'))
      throw new Error('path-conversion-failed');
    return result.stdout.slice(0, -1);
  };
  const linux = await convert('-u', path),
    roundtrip = await convert('-w', linux);
  const normalized = (value: string) =>
    win32.normalize(value).replace(/^[a-z]:/, (value) => value.toUpperCase());
  if (!isPathText(linux) || !posix.isAbsolute(linux) || normalized(roundtrip) !== normalized(path))
    throw new Error('lossy-path');
  return linux;
}
