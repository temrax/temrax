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
