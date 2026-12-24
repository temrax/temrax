// A native worker without a client, for work-native.test.ts and work-native-stop.test.ts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { runNativeWork } from '../../src/work/native.ts';
import type { WorkerInput } from '../../src/work/turn.ts';

// Supply the terminal proof independently of the stream. A crash cleanup proves
// the process ran even if no output was captured. A launch failure proves it did not.
export function terminal(
  state: 'crash-cleanup' | 'launch-failed',
  events: readonly object[],
  stop?: 'aborted' | 'deadline',
) {
  let launches = 0;
  return {
    count: () => launches,
    run(input: WorkerInput) {
      return runNativeWork(
        join(input.directory, 'client'),
        {
          executable: process.execPath,
          cwd: input.tree,
          args: [],
          env: {},
          input: '',
          deadline: stop === 'deadline' ? 0 : input.deadline,
          signal: stop === 'aborted' ? AbortSignal.abort() : input.signal,
        },
        input.progress,
        () => input.starting('client'),
        {
          async start(slot, command) {
            launches++;
            for (const event of events)
              command.capture!.output('stdout', Buffer.from(JSON.stringify(event) + '\n'));
            command.capture!.closed();
            return { slot, generation: 1, token: randomUUID() };
          },
          inspect: () => ({ state }),
          cancel: () => assert.fail('a terminal proof needs no cancellation'),
        },
      );
    },
  };
}
