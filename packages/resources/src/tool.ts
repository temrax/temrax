// The process seam of resource adapters. Adapters never start a process themselves: the entry
// layer supplies a supervised execution (the supervisor's streaming execution has exactly this
// shape) per lane, and an adapter runs at most one call per lane at a time, because a supervisor
// job directory admits one active generation (record 0007 decision 6).

export interface ToolCommand {
  readonly executable: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly input: string;
  readonly sensitiveValues?: readonly string[];
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
}
export interface ToolResult {
  readonly started: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly aborted: boolean;
  readonly expired: boolean;
  readonly confirmedEnd: boolean;
}
export type ToolExecution = (command: ToolCommand) => Promise<ToolResult>;

/** What a call came to: the exit code and output, or why it has none. */
export type ToolAnswer =
  | { readonly kind: 'exited'; readonly code: number; readonly stdout: string }
  | { readonly kind: 'aborted' | 'expired' | 'failed' };

/**
 * Runs each call on its lane, one after the other per lane. A call that throws, ends unconfirmed
 * or has no exit code is `failed`; its output is never looked at.
 */
export class Lanes {
  readonly #execution: (lane: string) => ToolExecution;
  readonly #tails = new Map<string, Promise<unknown>>();
  constructor(execution: (lane: string) => ToolExecution) {
    this.#execution = execution;
  }
  run(lane: string, command: ToolCommand): Promise<ToolAnswer> {
    const previous = this.#tails.get(lane) ?? Promise.resolve();
    const current = previous.then(() => this.#once(lane, command));
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(lane, tail);
    void tail.then(() => {
      if (this.#tails.get(lane) === tail) this.#tails.delete(lane);
    });
    return current;
  }
  async #once(lane: string, command: ToolCommand): Promise<ToolAnswer> {
    let result: ToolResult;
    try {
      result = await this.#execution(lane)(command);
    } catch {
      return { kind: 'failed' };
    }
    if (result.confirmedEnd !== true) return { kind: 'failed' };
    if (result.aborted === true) return { kind: 'aborted' };
    if (result.expired === true) return { kind: 'expired' };
    if (result.started !== true || !Number.isSafeInteger(result.code)) return { kind: 'failed' };
    return { kind: 'exited', code: result.code as number, stdout: result.stdout };
  }
}
