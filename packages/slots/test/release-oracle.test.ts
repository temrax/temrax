// Gegenprobe of the release rule for helper failures at the slot API (claim 9): for each scenario
// the run's class must be the oracle's, and the hold is released exactly when the oracle says so.
// The oracle and the scenarios: `supervisor/test/support/release-scenarios.ts`.
import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  confirmedEnd,
  oracleCases,
  scenario,
  scenarioSupervisor,
  type OracleClass,
} from '../../supervisor/test/support/release-scenarios.ts';
import { openSlotsWith, type RunOutcome } from '../src/slots.ts';
import { SlotRefusal } from '../src/refusal.ts';
import { realProbe } from './support/probe.ts';
import { settings, stateRoot } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

const classOf = (outcome: RunOutcome): OracleClass =>
  outcome.outcome === 'ended'
    ? 'job_result'
    : outcome.outcome === 'unconfirmed'
      ? 'end_unconfirmed'
      : (outcome.helper?.outcome ?? 'launch_refused');

for (const entry of oracleCases()) {
  const behaviour = scenario(entry.id);
  test(
    `slots: release oracle ${entry.id} (${entry.class}, release ${entry.release})`,
    helperOptions({ skip: behaviour.skip }),
    async (t) => {
      const supervisor = scenarioSupervisor(behaviour);
      const api = openSlotsWith(
        { stateRoot: stateRoot(t), settings: settings({ load: 1 }) },
        { identity: realProbe(), supervisor, pollMs: 20, lockWaitMs: 300 },
      );
      const hold = await api.acquire({ request: 'load' }, { label: 'toy' });
      const running = hold.run({ executable: process.execPath, cwd: process.cwd(), args: [] });
      let observed: OracleClass;
      let released: boolean;
      if (entry.id === 'S15') {
        // While the timed-out launch is unresolved the hold stays, and nothing is told yet.
        await delay(200);
        await assert.rejects(hold.release(), SlotRefusal);
        observed = 'end_unconfirmed';
        released = false;
        supervisor.settle(confirmedEnd);
        await running;
      } else {
        try {
          observed = classOf(await running);
        } catch (error) {
          assert.ok(error instanceof SlotRefusal);
          // `run_active`: the job directory's earlier run has no confirmed end.
          observed = error.code === 'run_active' ? 'end_unconfirmed' : (error.code as OracleClass);
        }
        try {
          await hold.release();
          released = true;
        } catch (error) {
          assert.ok(error instanceof SlotRefusal && error.code === 'run_active');
          released = false;
        }
      }
      assert.equal(observed, entry.class);
      assert.equal(released, entry.release);
    },
  );
}
