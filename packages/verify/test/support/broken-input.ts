// A Git whose input breaks. The system tells a Git that ended early apart from a failure by the name of the
// error on that input, and macOS has a second name for it.
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

/** Every program started from now on reports the error of this name on its input. */
export function brokenInput(t: TestContext) {
  const original = childProcess.execFile;
  const ends: Promise<unknown>[] = [];
  let code = '';
  childProcess.execFile = ((...args: Parameters<typeof original>) => {
    const child = original(...args);
    ends.push(once(child, 'close'));
    const error = Object.assign(new Error('invented'), { code });
    queueMicrotask(() => child.stdin?.emit('error', error));
    return child;
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  return {
    name: (next: string) => {
      code = next;
    },
    /** A refused call does not wait for its Git, which still stands in the folder. */
    ended: () => Promise.all(ends),
  };
}

/**
 * Every program started from now on for which `matches` holds ends with the exit code that `answer`
 * names and writes nothing. Every other one starts as it is. This needs no program in place of Git,
 * which Windows would want compiled.
 */
export function answeredCall(t: TestContext, matches: (args: readonly string[]) => boolean) {
  const original = childProcess.execFile;
  let code = 0;
  let count = 0;
  childProcess.execFile = ((...call: Parameters<typeof original>) => {
    if (!matches(call[1] as readonly string[])) return original(...call);
    count += 1;
    const [, , ...rest] = call;
    return original(process.execPath, ['-e', `process.exitCode = ${code}`], ...rest);
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  });
  return {
    answer: (next: number) => {
      code = next;
      count = 0;
    },
    /** How often it was asked since the last `answer`. */
    count: () => count,
  };
}
