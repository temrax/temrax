import { spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import type { Transport } from '@temrax/router';
import { nativeExecution, wslExecution } from '@temrax/supervisor/execution';
import type { Execution, WslOptions } from '@temrax/supervisor/execution';
import type { NativeSlotSeams } from './native-slot.ts';

// Where a shell runs inside a WSL distribution.
export interface WslTarget {
  readonly executable: string;
  readonly distribution: string;
}

export interface ShellAnswer {
  readonly code: number | null;
  readonly stdout: string;
}

// Everything a command takes from the machine it runs on. Tests replace the parts they control:
// the home and temporary folders, the environment, the HTTP transport, the output and the
// executions.
export interface Host {
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  // The user's home folder, the root of the CLI's places.
  readonly home: string;
  // Where `doctor` makes its disposable folders.
  readonly temporary: string;
  // The Node executable that runs the CLI; the Git reader runs on it.
  readonly node: string;
  readonly transport: Transport;
  // Writes one line of standard output.
  readonly write: (line: string) => void;
  // Passes on the output of a command `slot run` started; standard output stays the one line.
  readonly output: (channel: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  // The supervised execution of a native slot.
  readonly execution: (slot: string) => Execution;
  // The supervised execution of a Linux slot in a WSL distribution.
  readonly wslExecution: (options: WslOptions) => Execution;
  // Runs a short read-only shell script in a WSL distribution and returns its output. The WSL
  // executable reads its own options unquoted, so it is started directly, as the supervisor's
  // WSL transport does, with the script on standard input.
  readonly wslShell: (target: WslTarget, script: string) => Promise<ShellAnswer>;
  // How `route` waits for the shared native job directory; the host's supervisor and clock when
  // absent.
  readonly nativeSlot?: NativeSlotSeams;
}

const SHELL_MS = 60_000;

function runWslShell(target: WslTarget, script: string): Promise<ShellAnswer> {
  return new Promise((resolve) => {
    const child = spawn(
      target.executable,
      ['--distribution', target.distribution, '--exec', '/bin/sh', '-s'],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        timeout: SHELL_MS,
      },
    );
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text: string) => (stdout += text));
    child.on('error', () => resolve({ code: null, stdout: '' }));
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(script);
  });
}

export function processHost(): Host {
  return {
    platform: process.platform,
    environment: process.env,
    home: homedir(),
    temporary: realpathSync.native(tmpdir()),
    node: process.execPath,
    transport: (url, init) => fetch(url, init),
    write: (line) => process.stdout.write(`${line}\n`),
    output: (_channel, bytes) => process.stderr.write(bytes),
    execution: (slot) => nativeExecution(slot),
    wslExecution: (options) => wslExecution(options),
    wslShell: runWslShell,
  };
}
