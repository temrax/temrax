// The shared GitHub transport: the `gh` CLI with an argument vector the adapter built,
// never a shell. `gh` authenticates itself; the adapter never reads, stores or passes a token.
import { spawn } from 'node:child_process';

/** Closed failure classification of a non-zero `gh` call; raw stderr never leaves this module. */
export type GhFailure = 'auth' | 'network';

export interface GhAnswer {
  /** The exit code; `null` when the call was stopped or its output passed the limit. */
  readonly exit: number | null;
  readonly stdout: Uint8Array;
  /** Closed diagnosis when `exit` is non-zero and `gh` clearly proved auth or network failure. */
  readonly failure?: GhFailure;
}
/**
 * Runs `gh` once with `args`, writes `input` to its stdin and returns its exit code and stdout of
 * at most `limit` bytes. Stderr is classified internally into a closed cause and never returned.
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
  /** Monotonic milliseconds; `performance.now` unless a test fixes the clock. */
  readonly clock?: () => number;
}

const STDERR_LIMIT = 8192;
const STDOUT_INSPECT_LIMIT = 16384;
const AUTH_STDERR =
  /\b(?:not logged into|gh auth login|authentication required|bad credentials|http 401)\b/iu;
const NETWORK_STDERR =
  /\b(?:error connecting to|check your internet connection|no such host|temporary failure in name resolution|name or service not known|network is unreachable|network is down|no route to host|connection refused|connection reset by peer|dial tcp|i\/o timeout|failed to connect|tls handshake timeout|could not resolve host|wsarecv|wsasend|getaddrinfo|connectex|unexpected eof)\b/iu;

/** Classifies a non-zero `gh` result into a closed cause without exposing raw `gh` text. */
export function classifyGhFailure(
  exit: number | null,
  stdout: Uint8Array,
  stderr: Uint8Array = new Uint8Array(),
): GhFailure | undefined {
  if (exit === null || exit === 0) return undefined;
  if (exit === 4) return 'auth';
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const outText = stdout.byteLength <= STDOUT_INSPECT_LIMIT ? decoder.decode(stdout).trim() : '';
  if (outText.startsWith('{')) {
    try {
      const parsed = JSON.parse(outText) as Record<string, unknown>;
      if (
        parsed.status === '401' ||
        parsed.status === 401 ||
        parsed.message === 'Bad credentials' ||
        parsed.message === 'Requires authentication'
      )
        return 'auth';
    } catch {
      /* Ignore non-JSON stdout. */
    }
  }
  const errText = decoder.decode(stderr.subarray(0, STDERR_LIMIT));
  const network = NETWORK_STDERR.test(errText);
  if (AUTH_STDERR.test(errText) && !network) return 'auth';
  if (outText === '' && network) return 'network';
  return undefined;
}

// Variables that would move a call to another host or repository, or write traffic to stderr.
const droppedVariables = new Set(['GH_HOST', 'GH_REPO', 'GH_DEBUG', 'DEBUG']);

/** The child environment: the caller's, without the dropped variables, never prompting. */
export function ghEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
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
  const {
    program = 'gh',
    prefix = [],
    timeout = 120_000,
    clock = () => performance.now(),
  } = options;
  return Object.freeze<GhRunner>({
    run: (args, input, limit) =>
      new Promise<GhAnswer>((resolve) => {
        const chunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        const began = clock();
        const none: GhAnswer = Object.freeze({ exit: null, stdout: new Uint8Array() });
        let size = 0;
        let errSize = 0;
        let settled = false;
        let child: ReturnType<typeof spawn>;
        // The call settles once: at its end, or as no answer at its limit, whatever still holds
        // its pipes (a grandchild may keep stdout or stderr open long after the program ended).
        const settle = (answer: GhAnswer) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(answer);
        };
        const stop = () => {
          settle(none);
          child.kill('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
        };
        try {
          child = spawn(program, [...prefix, ...args], {
            env: ghEnvironment(process.env),
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
          });
        } catch {
          resolve(none);
          return;
        }
        const timer = setTimeout(stop, timeout);
        child.stdout!.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > limit) stop();
          else chunks.push(chunk);
        });
        child.stderr!.on('data', (chunk: Buffer) => {
          if (errSize >= STDERR_LIMIT) return;
          const kept = chunk.subarray(0, STDERR_LIMIT - errSize);
          errSize += kept.length;
          errChunks.push(kept);
        });
        child.stdout!.on('error', () => settle(none));
        child.stderr!.on('error', () => {});
        child.stdin!.on('error', () => {});
        child.stdin!.end(input ?? undefined);
        // A program that cannot start, or a pipe that fails, is a failed call; a later `close`
        // cannot turn it into an answer.
        child.on('error', () => settle(none));
        child.on('close', (code) => {
          // An answer that ends at or after the limit is no answer, however complete it looks.
          if (code === null || clock() - began >= timeout) settle(none);
          else {
            const stdout = new Uint8Array(Buffer.concat(chunks));
            const failure =
              code === 0 ? undefined : classifyGhFailure(code, stdout, Buffer.concat(errChunks));
            settle(
              failure === undefined ? { exit: code, stdout } : { exit: code, stdout, failure },
            );
          }
        });
      }),
  });
}
