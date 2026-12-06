// The slot state folder of verify runs through `temrax verify` and `temrax doctor`
// (`evidence.verify.stateDir`, configuration version 4): taken from the base commit only, never from
// the candidate; an invalid name or an unknown version stops both commands beside its valid twin; a
// run with the field set does not wait for a holder of the `execution.slots` folder, and without it
// does. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { run } from '../src/cli.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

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
// One load slot in the shared folder, as the pinned-review starter holds it. The deadline is far
// beyond any case: a contender that must wait waits until the holder lets go.
const SHARED = { load: 1, acquisitionDeadlineMs: 600000, stateDir: 'example-reviews' };
const config = (verify?: Record<string, unknown>) => ({
  schemaVersion: 4,
  execution: { slots: SHARED },
  ...(verify === undefined ? {} : { evidence: { verify } }),
});

interface StateWorld extends World {
  readonly state: string;
  /** Commits `temrax.config.json` alone on top of the candidate, which becomes the base. */
  rulesOnlyCandidate(config: unknown): void;
  /** Every entry below `<state>/execution`: slot state folders and the job roots beside them. */
  executionEntries(): string[];
  line(): Record<string, any>;
  verify(operation: string, ...extra: string[]): Promise<number>;
  doctor(): Promise<Check>;
  execution(): string[];
}

function stateWorld(t: TestContext, baseConfig: unknown): StateWorld {
  const world = makeWorld(t, { config: baseConfig, candidateFiles: PROJECT });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  const state = placesOf(world.home).state;
  const line = () => JSON.parse(world.lines.at(-1)!);
  let base = world.base;
  const git = (...args: string[]) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    }).trim();
  return {
    ...world,
    state,
    line,
    rulesOnlyCandidate(next) {
      base = git('rev-parse', 'HEAD');
      writeFileSync(join(world.repository, 'temrax.config.json'), JSON.stringify(next, null, 2));
      git('add', 'temrax.config.json');
      git(
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'invented rules change',
      );
    },
    executionEntries: () => {
      const folder = join(state, 'execution');
      return existsSync(folder) ? readdirSync(folder).sort() : [];
    },
    verify: (operation, ...extra) =>
      run(
        [
          'verify',
          operation,
          '--repository',
          world.repository,
          '--base',
          base,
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
          base,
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

test(
  'claim 8 at `temrax verify` and `doctor`: an invalid folder or unknown version stops both; the valid twin plans',
  helperOptions(),
  async (t) => {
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
  },
);

test('the folder comes from the base, never from the candidate', helperOptions(), async (t) => {
  // A change of the rules alone is admitted and runs; the candidate names another folder, and the
  // base's own (none: the shared one; then one of verify's own) decides where the run holds its slot
  // and puts its job directories.
  for (const [base, expected] of [
    [config(), 'example-reviews'],
    [config({ stateDir: 'example-verify' }), 'example-verify'],
  ] as const) {
    const world = stateWorld(t, base);
    world.rulesOnlyCandidate(config({ stateDir: 'example-candidate' }));
    assert.equal((await world.doctor()).detail.slotStateDir, expected);
    const ran = await approveAndRun(world);
    assert.deepEqual([ran.outcome, ran.reason, ran.counts.fresh], ['passed', null, 1], expected);
    assert.deepEqual(world.executionEntries(), [expected, `${expected}.jobs`], expected);
  }
});

test(
  'a verify run with its own folder does not wait for a holder of the shared folder; without it, it waits',
  helperOptions(),
  async (t) => {
    // A holder of the one load slot of the shared folder, as the pinned-review starter holds it; the
    // run starts beside it, and the shared folder's queue is watched until a verify contender joins
    // it or the run ends.
    const race = async (world: StateWorld) => {
      const slots = openSlots({
        stateRoot: world.state,
        settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED } },
      });
      const held = await slots.acquire({ request: 'load' }, { label: 'review' });
      assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);
      let settled = false;
      const running = world
        .verify('run', '--approval', world.line().approval)
        .finally(() => (settled = true));
      for (;;) {
        const status = await slots.status();
        if (status.waiting.some((entry) => entry.label === 'verify')) {
          // Queued while the holder still holds the one slot; the run goes on once it lets go.
          assert.deepEqual(
            status.holds.map((entry) => entry.label),
            ['review'],
          );
          await held.release();
          return { queued: true, exit: await running };
        }
        if (settled) {
          // Ended without queueing: the holder is still the only one in the shared folder.
          const after = await slots.status();
          assert.deepEqual(
            [after.holds.map((entry) => entry.label), after.waiting],
            [['review'], []],
          );
          await held.release();
          return { queued: false, exit: await running };
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    // With the field: the run takes its own folder and passes while the shared slot stays held.
    const own = stateWorld(t, config({ stateDir: 'example-verify' }));
    assert.deepEqual(await race(own), { queued: false, exit: EXIT.passed });
    assert.deepEqual(
      [own.line().outcome, own.line().reason, own.line().stopped],
      ['passed', null, null],
    );
    assert.deepEqual(own.execution(), ['example-reviews', 'example-verify']);

    // Without it: the run queues behind the same holder in the shared folder and passes only after
    // the holder let go.
    const waiting = stateWorld(t, config());
    assert.deepEqual(await race(waiting), { queued: true, exit: EXIT.passed });
    assert.deepEqual([waiting.line().outcome, waiting.line().reason], ['passed', null]);
    assert.deepEqual(waiting.execution(), ['example-reviews']);
  },
);

test(
  'a link in place of the verify folder is never used as slot state',
  helperOptions(),
  async (t) => {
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
  },
);
