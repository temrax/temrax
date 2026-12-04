// Gegenprobe of the release rule for helper failures at the execution layer (claim 9): for each
// scenario the class the caller is told must be the oracle's, and the job directory admits the
// next job (nothing reserved, or the latest job in a terminal state) exactly when the oracle
// releases. The oracle and the scenarios: `support/release-scenarios.ts`.
import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionWith, UnconfirmedEnd } from '../src/execution.ts';
import { terminalStates } from '../src/host.ts';
import {
  HelperFailure,
  oracleCases,
  scenario,
  scenarioSupervisor,
  type OracleClass,
} from './support/release-scenarios.ts';

for (const entry of oracleCases()) {
  const behaviour = scenario(entry.id);
  // A timed-out launch without a helper failure is waited out until its state resolves (as
  // before this package); the slot API case of the same scenario judges it.
  const skip = behaviour.skip || (entry.id === 'S15' && 'judged through the slot API');
  test(
    `execution: release oracle ${entry.id} (${entry.class}, release ${entry.release})`,
    { skip },
    async (t) => {
      const folder = mkdtempSync(join(tmpdir(), 'temrax-release-oracle-'));
      t.after(() => rmSync(folder, { recursive: true, force: true }));
      const supervisor = scenarioSupervisor(behaviour);
      let observed: OracleClass;
      try {
        const result = await executionWith(
          supervisor,
          folder,
        )({
          executable: process.execPath,
          cwd: folder,
          args: [],
          env: {},
          input: '',
        });
        observed = result.started && result.code !== null ? 'job_result' : 'launch_refused';
      } catch (error) {
        if (error instanceof HelperFailure) observed = error.record.outcome;
        else if (error instanceof UnconfirmedEnd) observed = 'end_unconfirmed';
        else throw error;
      }
      assert.equal(observed, entry.class);
      const latest = supervisor.recover() === undefined ? undefined : supervisor.inspect();
      assert.equal(latest === undefined || terminalStates.includes(latest.state), entry.release);
    },
  );
}
