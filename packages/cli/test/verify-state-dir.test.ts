// The slot state folder of verify runs through `temrax verify` and `temrax doctor`
// (`evidence.verify.stateDir`, configuration version 4): taken from the base commit only, never from
// the candidate; an invalid name or an unknown version stops both commands beside its valid twin; a
// run with the field set does not wait for a holder of the `execution.slots` folder, and without it
// does. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { run } from '../src/cli.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';

const passing = "import test from 'node:test';\ntest('adds', () => {});\n";
const PROJECT = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  '.gitignore': '.temrax/\n',
};
const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};
const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];
// One load slot in the shared folder, as the pinned-review starter holds it; a short wait so the
// case that must wait ends soon. The deadline bounds only the waiting case.
const SHARED = { load: 1, acquisitionDeadlineMs: 1500, stateDir: 'example-reviews' };
const config = (verify?: Record<string, unknown>) => ({
  schemaVersion: 4,
  execution: { slots: SHARED },
  ...(verify === undefined ? {} : { evidence: { verify } }),
});

interface StateWorld extends World {
  readonly state: string;
  line(): Record<string, any>;
  verify(operation: string, ...extra: string[]): Promise<number>;
  doctor(): Promise<Check>;
  execution(): string[];
}

function stateWorld(
  t: TestContext,
  base: unknown,
  candidateFiles: Record<string, string> = PROJECT,
): StateWorld {
  const world = makeWorld(t, { config: base, candidateFiles });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  const state = placesOf(world.home).state;
  const line = () => JSON.parse(world.lines.at(-1)!);
  return {
    ...world,
    state,
    line,
    verify: (operation, ...extra) =>
      run(
        [
          'verify',
          operation,
          '--repository',
          world.repository,
          '--base',
          world.base,
          '--contract',
          contract,
          '--git',
          gitPath(),
          ...extra,
        ],
        world.host,
      ),
    async doctor() {
      await run(
        [
          'doctor',
          '--git',
          gitPath(),
          '--verify-repository',
          world.repository,
          '--verify-base',
          world.base,
        ],
        world.host,
      );
      const report = line() as DoctorReport;
      return report.checks.find((entry) => entry.id === 'verify.configuration')!;
    },
    // The slot state folders below `<state>/execution`, without the job roots beside them.
    execution: () => {
      const folder = join(state, 'execution');
      if (!existsSync(folder)) return [];
      return readdirSync(folder)
        .filter((name) => !name.includes('.'))
        .sort();
    },
  };
}

async function approveAndRun(world: StateWorld): Promise<Record<string, any>> {
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
  const approval = world.line().approval;
  await world.verify('run', '--approval', approval);
  return world.line();
}

test('claim 8 at `temrax verify` and `doctor`: an invalid folder or unknown version stops both; the valid twin plans', async (t) => {
  const refused: [string, unknown, string][] = [
    ['a climbing name', config({ stateDir: '../example' }), 'invalid_document'],
    ['a path', config({ stateDir: 'example/verify' }), 'invalid_document'],
    ['upper case', config({ stateDir: 'Example' }), 'invalid_document'],
    ['a device name', config({ stateDir: 'nul' }), 'invalid_document'],
    [
      'the field in version 3',
      { ...config({ stateDir: 'example-verify' }), schemaVersion: 3 },
      'invalid_document',
    ],
    [
      'an unknown version',
      { ...config({ stateDir: 'example-verify' }), schemaVersion: 5 },
      'unsupported_version',
    ],
  ];
  for (const [name, base, code] of refused) {
    const world = stateWorld(t, base);
    assert.equal(await world.verify('plan'), EXIT.domainBlocked, name);
    const stopped = world.line();
    assert.deepEqual(
      [stopped.outcome, stopped.stage, stopped.reason, stopped.detail],
      ['blocked', 'plan', 'configuration_refused', { code }],
      name,
    );
    const configuration = await world.doctor();
    assert.deepEqual(
      [configuration.status, configuration.reason, configuration.detail],
      ['blocked', 'configuration_refused', { code }],
      name,
    );
    // No slot state folder was made, under any name.
    assert.deepEqual(world.execution(), [], name);
  }
  // The valid twins: the field names verify's folder, or is absent and verify shares the section's.
  for (const [base, folder] of [
    [config({ stateDir: 'example-verify' }), 'example-verify'],
    [config(), 'example-reviews'],
    [{ schemaVersion: 4 }, 'default'],
  ] as const) {
    const world = stateWorld(t, base);
    assert.equal(await world.verify('plan'), EXIT.passed, folder);
    assert.equal(world.line().outcome, 'planned', folder);
    const configuration = await world.doctor();
    assert.deepEqual(
      [configuration.status, configuration.detail.slotStateDir],
      ['passed', folder],
      folder,
    );
  }
});

test('the folder comes from the base, never from the candidate', async (t) => {
  // The candidate names another folder; the base's own (here: none, then one) decides.
  const candidateFiles = (stateDir: string) => ({
    ...PROJECT,
    'temrax.config.json': JSON.stringify(config({ stateDir })),
  });
  // A candidate that changes `temrax.config.json` is a rules change and blocks at admission; the
  // run still takes, and records, only the base's folder.
  for (const [base, expected] of [
    [config(), 'example-reviews'],
    [config({ stateDir: 'example-verify' }), 'example-verify'],
  ] as const) {
    const world = stateWorld(t, base, candidateFiles('example-candidate'));
    assert.equal((await world.doctor()).detail.slotStateDir, expected);
    await approveAndRun(world);
    assert.equal(existsSync(join(world.state, 'execution', 'example-candidate')), false);
  }
});

test('a verify run with its own folder does not wait for a holder of the shared folder; without it, it waits', async (t) => {
  const hold = async (world: StateWorld) => {
    // A holder of the one load slot of the shared folder, as the pinned-review starter holds it.
    const slots = openSlots({
      stateRoot: world.state,
      settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED } },
    });
    const held = await slots.acquire({ request: 'load' }, { label: 'review' });
    return { slots, held };
  };

  // With the field: the run takes its own folder and passes while the shared slot stays held.
  const own = stateWorld(t, config({ stateDir: 'example-verify' }));
  const shared = await hold(own);
  const ran = await approveAndRun(own);
  assert.deepEqual([ran.outcome, ran.reason, ran.stopped], ['passed', null, null]);
  assert.deepEqual(own.execution(), ['example-reviews', 'example-verify']);
  const status = await shared.slots.status();
  assert.deepEqual(
    status.holds.map((entry) => entry.label),
    ['review'],
  );
  await shared.held.release();

  // Without it: the same holder keeps the run out of the shared folder until its deadline.
  const waiting = stateWorld(t, config());
  const holder = await hold(waiting);
  const blocked = await approveAndRun(waiting);
  assert.deepEqual([blocked.outcome, blocked.reason], ['blocked', 'interrupted']);
  assert.deepEqual(waiting.execution(), ['example-reviews']);
  await holder.held.release();
});

test('a link in place of the verify folder is never used as slot state', async (t) => {
  const world = stateWorld(t, config({ stateDir: 'example-verify' }));
  const elsewhere = join(world.root, 'elsewhere');
  mkdirSync(elsewhere);
  mkdirSync(join(world.state, 'execution'), { recursive: true });
  symlinkSync(
    elsewhere,
    join(world.state, 'execution', 'example-verify'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const ran = await approveAndRun(world);
  assert.deepEqual([ran.outcome, ran.reason], ['blocked', 'interrupted']);
  // Nothing was written through the link.
  assert.deepEqual(readdirSync(elsewhere), []);
});
