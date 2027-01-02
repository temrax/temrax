import type { Readable, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { extname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { PersonalHostPlace, Transport } from '@temrax/router';
import { nativeExecution, wslExecution } from '@temrax/supervisor/execution';
import type { Execution, WslOptions } from '@temrax/supervisor/execution';
import type { GitHubRunner } from '@temrax/vcs-github';
import type { GitPushRunner } from './git-push.ts';
import { hiddenAnswer } from './hidden-answer.ts';
import type { NativeSlotSeams } from './native-slot.ts';
import type { LiveCollection } from './ui/live-inputs.ts';
import { inContainer, liveBrowser, showPage } from './ui/browser.ts';
import type { DenyLookups } from './job-run.ts';

// Where a shell runs inside a WSL distribution.
export interface WslTarget {
  readonly executable: string;
  readonly distribution: string;
}

// The terminal the owner works at: `show` writes text for them to read, `ask` writes a question and
// answers the one line they type, or `null` at the end of input. Nothing written here is the
// command's output line.
export interface Terminal {
  show(text: string): void;
  ask(question: string): Promise<string | null>;
  // As `ask` for a secret: nothing of what is typed or pasted appears. Absent: it cannot be asked for.
  askHidden?(question: string): Promise<string | null>;
}

export interface ShellAnswer {
  readonly code: number | null;
  readonly stdout: string;
}

// Everything a command takes from the machine it runs on. Tests replace the parts they control:
// the home folder, the environment, the HTTP transport, the output and the
// executions.
export interface Host {
  readonly liveCollection?: LiveCollection;
  readonly platform: NodeJS.Platform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  // The user's home folder, the root of the CLI's places.
  readonly home: string;
  // Where installers put a client for every user, in place of the usual folders of the system.
  readonly programFolders?: readonly string[];
  // The Node executable that runs the CLI; the Git reader runs on it.
  readonly node: string;
  readonly transport: Transport;
  // Writes one line of standard output.
  readonly write: (line: string) => void;
  // Passes on the output of a command `slot run` started; standard output stays the one line.
  readonly output: (channel: 'stdout' | 'stderr', bytes: Uint8Array) => void;
  // Notifies a caller when the underlying stderr stream fails asynchronously (for example EPIPE
  // after a caller closes the pipe) and returns an unsubscribe function.
  readonly onStderrError?: (listener: () => void) => () => void;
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
  // How a job judges its deny paths before any attempt (`checkDeny`); the host's file system when
  // absent.
  readonly denyLookups?: DenyLookups;
  // The terminal of an interactive command, or `null` when standard input or standard error is no
  // terminal. Absent: there is none.
  readonly terminal?: () => Terminal | null;
  // Whether standard output itself is an interactive terminal (never true for pipes or redirects).
  readonly stdoutTty?: boolean;
  // Lazily opened only for commands that explicitly read a record.
  readonly stdin?: () => Readable;
  // Starts another Temrax command that runs on alone. Its output, its exit and its failure reach
  // nobody. Nothing starts when absent.
  readonly background?: (
    argv: readonly string[],
    environment: Readonly<Record<string, string | undefined>>,
  ) => void;
  // The host's clock; `Date` when absent.
  readonly now?: () => Date;
  // How the GitHub VCS adapter reaches GitHub: `gh` at the given path when absent; tests answer
  // with recorded answers.
  readonly github?: (gh: string) => GitHubRunner;
  // Isolated Git transport for non-GitHub single-user delivery: runs the validated `git` binary
  // when absent; tests supply recorded answers or local bare repositories.
  readonly gitPush?: (git: string) => GitPushRunner;
  // Shows a page of `temrax ui` in the user's browser and answers whether one could be started.
  // Absent: no browser is started.
  readonly inContainer?: typeof inContainer;
  readonly liveBrowser?: (
    repository: string,
  ) => ((address: string, consumed: AbortSignal) => Promise<boolean>) | null;
  readonly showPage?: (file: string, repository: string) => Promise<boolean>;
}

// Where the router reads this host's personal-host mark: the platform, the environment as the
// process got it (before the reduction a child's environment gets) and the home folder.
export function personalHostPlace(host: Host): PersonalHostPlace {
  return { platform: host.platform, environment: host.environment, home: host.home };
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

// The process's terminal: questions and text on standard error, answers from standard input. Only
// when both are terminals, so a pipe or a file can never answer for the owner.
function processTerminal(): Terminal | null {
  if (process.stdin.isTTY !== true || process.stderr.isTTY !== true) return null;
  return {
    show: (text) => process.stderr.write(`${text}\n`),
    ask: (question) =>
      new Promise((resolve) => {
        const lines = createInterface({
          input: process.stdin,
          output: process.stderr,
          terminal: true,
        });
        let answered = false;
        lines.once('close', () => {
          if (!answered) resolve(null);
        });
        // An interrupt cancels the question: it answers as the end of input does.
        lines.once('SIGINT', () => lines.close());
        lines.question(question, (answer) => {
          answered = true;
          lines.close();
          resolve(answer);
        });
      }),
    askHidden: (question) =>
      hiddenAnswer(process.stdin, (text) => process.stderr.write(text), question),
  };
}

/**
 * Starts a program of Node and forgets it. The home folder is the working folder, so the project's own
 * folder can be deleted meanwhile.
 */
export const startAlone =
  (entry: string): NonNullable<Host['background']> =>
  (argv, environment) => {
    const child = spawn(process.execPath, [entry, ...argv], {
      cwd: homedir(),
      env: { ...environment },
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  };
const MAIN = fileURLToPath(new URL(`./main${extname(import.meta.url)}`, import.meta.url));

export interface StderrSink {
  readonly write: (bytes: Uint8Array) => boolean;
  readonly onBroken: (listener: () => void) => () => void;
}

interface StreamGuardState {
  broken: boolean;
  readonly listeners: Set<() => void>;
}

const streamGuards = new WeakMap<Writable, StreamGuardState>();

function markStreamBroken(state: StreamGuardState): void {
  if (state.broken) return;
  state.broken = true;
  const callbacks = [...state.listeners];
  state.listeners.clear();
  for (const listener of callbacks) {
    try {
      listener();
    } catch {
      // Never let a listener failure escape a stream error handler.
    }
  }
}

function guardState(stream: Writable): StreamGuardState {
  let state = streamGuards.get(stream);
  if (state !== undefined) return state;
  state = {
    broken: stream.destroyed || stream.writableEnded || !stream.writable,
    listeners: new Set(),
  };
  streamGuards.set(stream, state);
  const onFailure = () => markStreamBroken(state!);
  stream.on('error', onFailure);
  stream.on('close', onFailure);
  return state;
}

/**
 * Guards a writable stderr stream so synchronous write failures and asynchronous stream errors
 * (such as EPIPE on a closed pipe) never crash the CLI before final stdout output and cleanup.
 */
export function guardedStderr(stream: Writable): StderrSink {
  const state = guardState(stream);
  return {
    write(bytes) {
      if (state.broken || stream.destroyed || stream.writableEnded || !stream.writable) {
        markStreamBroken(state);
        return false;
      }
      try {
        stream.write(bytes, (error) => {
          if (error) markStreamBroken(state);
        });
        return !state.broken;
      } catch {
        markStreamBroken(state);
        return false;
      }
    },
    onBroken(listener) {
      if (state.broken || stream.destroyed || stream.writableEnded || !stream.writable) {
        markStreamBroken(state);
        listener();
        return () => undefined;
      }
      state.listeners.add(listener);
      return () => {
        state.listeners.delete(listener);
      };
    },
  };
}

export function processHost(): Host {
  const stderr = guardedStderr(process.stderr);
  return {
    platform: process.platform,
    environment: process.env,
    home: homedir(),
    node: process.execPath,
    transport: (url, init) => fetch(url, init),
    write: (line) => process.stdout.write(`${line}\n`),
    output: (_channel, bytes) => {
      stderr.write(bytes);
    },
    onStderrError: (listener) => stderr.onBroken(listener),
    execution: (slot) => nativeExecution(slot),
    wslExecution: (options) => wslExecution(options),
    wslShell: runWslShell,
    terminal: processTerminal,
    stdoutTty: process.stdout.isTTY === true,
    stdin: () => process.stdin,
    now: () => new Date(),
    inContainer,
    liveBrowser: (repository) => liveBrowser(process.platform, process.env, repository),
    showPage: (file, repository) => showPage(file, process.platform, process.env, repository),
    background: startAlone(MAIN),
  };
}
