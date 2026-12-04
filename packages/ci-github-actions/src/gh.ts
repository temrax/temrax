// The one way this adapter reaches GitHub: the `gh` CLI with an argument vector the adapter built,
// never a shell. `gh` authenticates itself; the adapter never reads, stores or passes a token.
import { spawn } from 'node:child_process';

export interface GhAnswer {
  /** The exit code; `null` when the call was stopped or its output passed the limit. */
  readonly exit: number | null;
  readonly stdout: Uint8Array;
}
/**
 * Runs `gh` once with `args`, writes `input` to its stdin and returns its exit code and stdout of
 * at most `limit` bytes. Its stderr is never read.
 */
export interface GhRunner {
  run(args: readonly string[], input: Uint8Array | null, limit: number): Promise<GhAnswer>;
}
export interface GhCommandOptions {
  /** The program; `gh` found on `PATH` unless trusted configuration names another. */
  readonly program?: string;
  /** Fixed leading arguments of the program, for example a script path for a stand-in. */
  readonly prefix?: readonly string[];
  /** Milliseconds before the call is stopped. */
  readonly timeout?: number;
}

// Variables that would move a call to another host or repository, or write traffic to stderr.
const droppedVariables = new Set(['GH_HOST', 'GH_REPO', 'GH_DEBUG', 'DEBUG']);

/** The child environment: the caller's, without the dropped variables, never prompting. */
export function ghEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  const environment: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && !droppedVariables.has(name.toUpperCase())) environment[name] = value;
  return Object.assign(environment, {
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    NO_COLOR: '1',
  });
}

/** A `GhRunner` that starts the program directly with the adapter's argument vector. */
export function ghCommand(options: GhCommandOptions = {}): GhRunner {
  const { program = 'gh', prefix = [], timeout = 120_000 } = options;
  return Object.freeze<GhRunner>({
    run: (args, input, limit) =>
      new Promise<GhAnswer>((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let stopped = false;
        let child: ReturnType<typeof spawn>;
        const stop = () => {
          stopped = true;
          child.kill('SIGKILL');
        };
        try {
          child = spawn(program, [...prefix, ...args], {
            env: ghEnvironment(process.env),
            shell: false,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
          });
        } catch {
          resolve({ exit: null, stdout: new Uint8Array() });
          return;
        }
        const timer = setTimeout(stop, timeout);
        child.stdout!.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) stop();
          else chunks.push(chunk);
        });
        child.stdin!.on('error', () => {});
        child.stdin!.end(input ?? undefined);
        // A program that cannot start, or a pipe that fails, is a failed call; a later `close`
        // cannot turn it into an answer.
        child.on('error', () => {
          stopped = true;
          clearTimeout(timer);
          resolve({ exit: null, stdout: new Uint8Array() });
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({
            exit: stopped || code === null ? null : code,
            stdout: new Uint8Array(Buffer.concat(chunks)),
          });
        });
      }),
  });
}
