import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../../src/cli.ts';
import type { workCommand } from './work.ts';

export type Command = ReturnType<typeof workCommand>;

// In a shared process the test runner also listens for termination signals.
// Deliver the signal only to the handler registered by this invocation.
export function waitingTurn(c: Command, signal: 'SIGINT' | 'SIGTERM') {
  const prior = new Set(process.listeners(signal));
  const running = c.invoke({}, 'stop');
  const added = process.listeners(signal).filter((listener) => !prior.has(listener));
  assert.equal(added.length, 1);
  return { running, cancel: () => added[0]!(signal) };
}

export async function live(c: Command, running: Promise<unknown>) {
  const until = Date.now() + 60000;
  while (Date.now() < until) {
    const id = c.announced[0];
    if (id) {
      const lines: string[] = [];
      await run(['route', 'status', '--job', id], { ...c.host, write: (line) => lines.push(line) });
      const status = JSON.parse(lines[0]!);
      if (status.steps === 1) {
        assert.deepEqual(status, {
          state: 'running',
          elapsedMs: status.elapsedMs,
          steps: 1,
          tokens: null,
          lastEvent: 'item.completed',
        });
        return;
      }
    }
    await Promise.race([delay(50), running.then((value) => assert.fail(JSON.stringify(value)))]);
  }
  assert.fail('no live status');
}
