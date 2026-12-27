import assert from 'node:assert/strict';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { SHARED, type StateWorld } from './verify-state-dir.ts';

const signals = ['SIGINT', 'SIGTERM'] as const;

export function capture() {
  const before = signals.map((signal) => process.listeners(signal));
  return {
    send(signal: (typeof signals)[number]) {
      const added = signals.map((name, index) => {
        const listeners = process
          .listeners(name)
          .filter((listener) => !before[index]!.includes(listener));
        assert.equal(listeners.length, 1, name);
        return listeners[0]!;
      });
      added[signals.indexOf(signal)]!(signal);
    },
    restored() {
      assert.deepEqual(
        signals.map((signal) => process.listeners(signal)),
        before,
      );
    },
  };
}

export async function until(ready: () => Promise<boolean>) {
  const end = Date.now() + 60000;
  while (!(await ready())) {
    assert.ok(Date.now() < end, 'verification did not reach the expected state');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export function pool(world: StateWorld, stateDir: string) {
  return openSlots({
    stateRoot: world.state,
    settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED, stateDir } },
  });
}
