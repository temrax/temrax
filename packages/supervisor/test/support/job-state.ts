import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { hostSupervisor, terminalStates, type Ticket } from '../../src/host.ts';

// A busy runner can delay the first receipt. Stop on a real failure or a
// terminal state, and let the caller check the expected outcome.
export async function waitForJob(
  ticket: Ticket,
  expected: 'running' | 'confirmed-end',
  ready = () => true,
) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${expected}`);
    const current = hostSupervisor.inspect(ticket);
    if (current.state === expected && ready()) return current;
    if (terminalStates.includes(current.state))
      assert.fail(`Expected ${expected}, job ended in ${current.state}`);
    if (current.state === 'unconfirmed')
      assert.ok(['starting', 'writer-outstanding'].includes(current.reason), current.reason);
    await delay(50);
  }
}
