// The execution through the real slot API and the host's supervisor: each step's command runs as a
// supervised job in a load hold, with the explicit environment; its report reaches the adapter and
// its receipt and execution record are journalled. No retry anywhere (helper-backed calls).
import assert from 'node:assert/strict';
import test from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { openSlots } from '@temrax/slots';
import {
  environmentProfileDigest,
  executePlan,
  loadJournal,
  readExecutionRecord,
  type ExecutionRun,
  type ToolCommand,
} from '../src/index.ts';
import { executionWorld, ownedFolder } from './support/execution.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

// The toy tools as real programs: the test tool writes a toy report for its member and checks that
// the explicit environment reached it; the build tool ends at once.
const testTool = [
  "const fs = require('node:fs');",
  'const member = process.argv.at(-1).split("/").at(-1).replace(/\\.test\\.ts$/, "");',
  "fs.mkdirSync('.toy-reports', { recursive: true });",
  "const ok = process.env.TOY_PROFILE === 'toy-supervised';",
  "fs.writeFileSync('.toy-reports/' + member + '.json', JSON.stringify({ passed: ok ? 2 : 0, failed: ok ? 0 : 1, skipped: 0 }));",
  'process.exit(ok ? 0 : 1);',
].join('\n');
const tools: ReadonlyMap<string, ToolCommand> = new Map([
  ['node', { executable: process.execPath, args: ['-e', testTool, '--'] }],
  ['toy-compiler', { executable: process.execPath, args: ['-e', 'process.exit(0)', '--'] }],
]);
// Nothing is inherited: the job receives exactly this environment.
const environment = {
  TOY_PROFILE: 'toy-supervised',
  PATH: process.env.PATH ?? '',
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {}),
};

test(
  'a plan runs through the slot API and the supervisor and is journalled with receipts',
  helperOptions(),
  async (t) => {
    const world = await executionWorld(t, {
      environment,
      profile: environmentProfileDigest(environment, tools),
    });
    const stateRoot = ownedFolder(t, 'temrax-verify-slots-');
    const slots = openSlots({
      stateRoot,
      settings: {
        ...executionDefaults,
        slots: {
          ...executionDefaults.slots,
          stateDir: 'verify-test',
          acquisitionDeadlineMs: 120000,
        },
      },
    });
    const base = world.input({}, { tools, environment, slots });
    const run = (await executePlan({
      ...base,
      host: { ...base.host, platform: process.platform, arch: process.arch },
    })) as Extract<ExecutionRun, { outcome: 'executed' }>;
    assert.equal(run.outcome, 'executed');
    assert.deepEqual(
      run.obligations.map((entry) => entry.outcome),
      ['passed', 'passed', 'passed'],
      JSON.stringify(run.obligations),
    );
    assert.equal(run.verdict, 'passed');
    assert.deepEqual(run.locked, []);
    const journal = loadJournal(world.journalRoot, run.run);
    assert.equal(journal.dispatches.length, 3);
    for (const entry of journal.dispatches) {
      assert.equal(entry.terminal?.entry, 'end');
      if (entry.terminal?.entry !== 'end') continue;
      const execution = readExecutionRecord(
        Buffer.from((await world.store.get(entry.terminal.execution))!).toString('utf8'),
      );
      assert.equal(execution.outcome, 'ended');
      assert.equal(execution.exit, 0);
      const record = parseVerifyRecord(
        Buffer.from((await world.store.get(entry.terminal.record))!).toString('utf8'),
        'step-record',
      );
      assert.equal(record.outcome, 'passed');
    }
    // The hold is released: the slot state holds nothing.
    const status = await slots.status();
    assert.deepEqual(status.holds, []);
  },
);
