// Counts the Git processes that verification starts. Every start of the Git executable goes through
// `execFile`; the counter wraps it for the toy repository's Git path while the work runs.
import childProcess, { type ChildProcess } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

export interface GitStart {
  /** The subcommand and its arguments, after the options every call puts first. */
  readonly args: readonly string[];
  /** The temporary index the start reads in place of the repository's own, or `null`. */
  readonly index: string | null;
  /** How many commands the scripted slots had been handed when Git started. */
  readonly commands: number;
  /** The lines the start got on standard input. */
  asked: readonly string[];
}

/** The Git starts with the executable `git` while `work` runs, in order. */
export async function countGitStarts<T>(
  git: string,
  work: () => Promise<T>,
  commands: () => number = () => 0,
): Promise<{ readonly result: T; readonly starts: GitStart[] }> {
  const starts: GitStart[] = [];
  const target = childProcess as unknown as Record<'execFile', (...args: unknown[]) => unknown>;
  const original = target.execFile;
  target.execFile = function counting(this: unknown, ...call: unknown[]) {
    const [file, args, options] = call as [string, string[], { env?: NodeJS.ProcessEnv }];
    if (file === git) {
      let first = 0;
      while (args[first] === '-c') first += 2;
      const start: GitStart = {
        args: args.slice(first),
        index: options.env?.GIT_INDEX_FILE ?? null,
        commands: commands(),
        asked: [],
      };
      starts.push(start);
      const child = Reflect.apply(original, this, call) as ChildProcess;
      const end = child.stdin!.end.bind(child.stdin!);
      child.stdin!.end = ((input: Uint8Array) => {
        start.asked = Buffer.from(input).toString('utf8').split('\n').filter(Boolean);
        return end(input);
      }) as typeof end;
      return child;
    }
    return Reflect.apply(original, this, call);
  };
  syncBuiltinESMExports();
  try {
    return { result: await work(), starts };
  } finally {
    target.execFile = original;
    syncBuiltinESMExports();
  }
}

export const subcommands = (starts: readonly GitStart[]) => starts.map((start) => start.args[0]);
