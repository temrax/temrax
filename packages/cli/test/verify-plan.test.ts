// The listing part of `temrax verify` (REQ-VERIFY-016 before the start): a listing report is written
// only at its own spelling inside the checkout, and a listing that did not run to a successful end
// leaves its step without an inventory, whatever the adapter says of the missing report. A stub
// adapter and stub executions; invented names and files in the test's own folder.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  readdirSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StackAdapter, type StackResult } from '@temrax/core/evidence';
import { bindLaunchers, launcherTool } from '@temrax/stack-node';
import type { Execution, ExecutionResult } from '@temrax/supervisor/execution';
import { integrityOf, lockfileOf } from '../../stack-node/test/support/lockfile.ts';
import type { Host } from '../src/host.ts';
import {
  installedAdapter,
  countInventory,
  PlanStopped,
  stepFacts,
  verifyPlaces,
  writablePath,
  type PlannedChange,
  type Profile,
} from '../src/verify-plan.ts';
import { gitPath } from './support/world.ts';

function folder(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-verify-plan-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An empty folder of a repository with one commit. The repository begins above it, so nothing of Git lies in it. */
function checkoutFolder(t: TestContext): string {
  const root = folder(t);
  const identity = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
  for (const args of [
    ['init', '--quiet'],
    [...identity, 'commit', '--quiet', '--allow-empty', '--no-verify', '--message=Start'],
  ])
    execFileSync(gitPath(), ['-C', root, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    });
  mkdirSync(join(root, 'project'));
  return join(root, 'project');
}

const foldsCase = process.platform === 'win32' || process.platform === 'darwin';

test('a report path is writable only at its own spelling, without a link on its way', (t) => {
  const checkout = folder(t);
  mkdirSync(join(checkout, '.temrax', 'reports'), { recursive: true });
  assert.equal(writablePath(checkout, '.temrax/reports/list.json'), true);
  assert.equal(writablePath(checkout, 'missing/deeper/list.json'), true);
  writeFileSync(join(checkout, '.temrax', 'reports', 'list.json'), 'old');
  assert.equal(writablePath(checkout, '.temrax/reports/list.json'), true);
  for (const path of ['../list.json', './list.json', 'a//b.json', '.temrax/../list.json'])
    assert.equal(writablePath(checkout, path), false, path);
  // A folder where the file must be, and a file where a folder must be.
  assert.equal(writablePath(checkout, '.temrax/reports'), false);
  assert.equal(writablePath(checkout, '.temrax/reports/list.json/inner.json'), false);
  if (foldsCase) {
    // The existing file is spelled otherwise: it is another entry and is never removed.
    writeFileSync(join(checkout, '.temrax', 'reports', 'OTHER.JSON'), 'kept');
    assert.equal(writablePath(checkout, '.temrax/reports/other.json'), false);
    assert.equal(writablePath(checkout, '.TEMRAX/reports/list.json'), false);
  }
  let linked = true;
  try {
    symlinkSync(join(checkout, '.temrax', 'reports', 'list.json'), join(checkout, 'link.json'));
    symlinkSync(join(checkout, '.temrax'), join(checkout, 'linked'), 'junction');
  } catch {
    linked = false;
  }
  if (linked) {
    assert.equal(writablePath(checkout, 'link.json'), false);
    assert.equal(writablePath(checkout, 'linked/reports/list.json'), false);
  } else t.diagnostic('links cannot be created here; the link cases did not run');
});

const step = (id: string, tool: string) => ({
  id,
  class: 'test',
  members: [`${id}.test.mjs`],
  command: { tool, args: [], cwd: '.' },
});
const listing = {
  tool: 'example',
  args: ['--list'],
  cwd: '.',
  report: '.temrax/reports/list.json',
  stdout: true,
};

/** A planned change with one listed and one unlisted test step and an adapter that answers from
 * the reports it gets: `listed` for a report given, `not_listable` otherwise. */
function planned(
  checkout: string,
  reportRoot: string,
  tools = { command: 'example', listing: 'example', other: 'example' },
): { change: PlannedChange; asked: string[][] } {
  const asked: string[][] = [];
  const adapter = {
    async inventory(_steps: unknown, reports: readonly { step: string; report: string }[] = []) {
      for (const report of reports) assert.equal(report.report, '.temrax/reports/list.json');
      asked.push(reports.map((entry) => entry.step));
      const listed = new Set(reports.map((entry) => entry.step));
      return {
        outcome: 'answered',
        output: {
          steps: ['listed', 'plain'].map((id) =>
            listed.has(id)
              ? {
                  step: id,
                  outcome: 'listed',
                  files: [{ path: `${id}.test.mjs`, testKind: 'unit', cases: 2 }],
                }
              : { step: id, outcome: 'not_listable', files: null },
          ),
        },
      } satisfies StackResult<'inventory'>;
    },
  } as unknown as StackAdapter;
  const change = {
    reportRoot,
    candidate: { repository: checkout, git: gitPath() },
    head: 'HEAD',
    basePlan: { steps: [step('listed', tools.command), step('plain', tools.other)] },
    facts: new Map([
      ['listed', { listing: { ...listing, tool: tools.listing } }],
      ['plain', { listing: null }],
    ]),
    adapter,
  } as unknown as PlannedChange;
  return { change, asked };
}

/**
 * Only the places of an owned checkout start an adapter or a listing. The type check holds this at
 * both calls; nothing runs them.
 */
export function refusedStarts(
  [host, change, profile]: Parameters<typeof countInventory>,
  [, candidate, configuration]: Parameters<typeof installedAdapter>,
) {
  const places = verifyPlaces('/invented');
  // @ts-expect-error Nobody owns a checkout here, so no adapter may start.
  installedAdapter(host, candidate, configuration, 'a'.repeat(40), { profile, places });
  // @ts-expect-error Nobody owns a checkout here, so no listing may start.
  return countInventory(host, change, profile, places);
}

const ownPlaces = (state: string) => ({
  ...verifyPlaces(state),
  jobs: join(state, 'own'),
  reports: join(state, 'reports'),
});

const ended = (code: number | null, confirmedEnd = true): ExecutionResult => ({
  started: true,
  code,
  stdout: '{"listed":true}',
  stderr: '',
  aborted: false,
  expired: false,
  confirmedEnd,
});

async function inventoryWith(
  t: TestContext,
  result: ExecutionResult | null,
  tools: readonly string[] = ['example'],
) {
  const checkout = checkoutFolder(t);
  const root = folder(t);
  const { change, asked } = planned(checkout, root);
  const execution: Execution = async () => {
    if (result === null) throw new Error('not expected to start');
    return result;
  };
  const host = { execution: () => execution } as unknown as Host;
  const profile: Profile = {
    environment: {},
    tools: new Map(tools.map((name) => [name, { executable: process.execPath, args: [] }])),
  };
  const answer = await countInventory(host, change, profile, ownPlaces(folder(t)));
  assert.equal(answer.outcome, 'answered');
  const steps = answer.outcome === 'answered' ? answer.output.steps : [];
  return {
    root,
    host,
    profile,
    change,
    outcomes: steps.map((entry) => [entry.step, entry.outcome]),
    asked,
    checkout,
  };
}

test('a listing that ended with exit code 0 is the inventory; its failing twins have none', async (t) => {
  const passed = await inventoryWith(t, ended(0));
  assert.deepEqual(passed.outcomes, [
    ['listed', 'listed'],
    ['plain', 'not_listable'],
  ]);
  assert.deepEqual(passed.asked, [['listed']]);
  assert.deepEqual(readdirSync(passed.checkout), []);
  assert.equal(readFileSync(join(passed.root, listing.report), 'utf8'), ended(0).stdout);
  const foreign = join(passed.checkout, listing.report);
  mkdirSync(join(passed.checkout, '.temrax/reports'), { recursive: true });
  writeFileSync(foreign, 'foreign');
  const twin = planned(passed.checkout, folder(t));
  await countInventory(passed.host, twin.change, passed.profile, ownPlaces(folder(t)));
  assert.deepEqual(twin.asked, [['listed']]);
  assert.equal(readFileSync(foreign, 'utf8'), 'foreign');
  // Exit 1 after a valid listing, an unconfirmed end, no exit code, and no tool: failed, never the
  // adapter's `not_listable` for a missing report.
  for (const [label, result, tools] of [
    ['exit 1', ended(1), ['example']],
    ['unconfirmed', ended(0, false), ['example']],
    ['no exit code', ended(null), ['example']],
    ['no tool', null, []],
  ] as const) {
    const twin = await inventoryWith(t, result, tools);
    assert.deepEqual(
      twin.outcomes,
      [
        ['listed', 'failed'],
        ['plain', 'not_listable'],
      ],
      label,
    );
  }
});

for (const scenario of ['matching', 'missing', 'integrity_mismatch', 'other step'] as const) {
  test(`inventory starts only its own bound launcher: ${scenario}`, async (t) => {
    const checkout = checkoutFolder(t);
    const manifests: Record<string, string> = {};
    const install = (name: string, version: string, bin: string, file: string) => {
      const path = 'node_modules/' + name;
      const manifest = JSON.stringify({ name, version, bin: { [bin]: file } });
      manifests[path + '/package.json'] = manifest;
      if (scenario !== 'missing' || name !== 'vitest') {
        mkdirSync(join(checkout, path), { recursive: true });
        writeFileSync(join(checkout, path, 'package.json'), manifest);
        writeFileSync(join(checkout, path, file), '');
      }
      return launcherTool({
        importer: '.',
        package: name,
        version,
        bin,
        integrity: integrityOf(name, version),
      });
    };
    const vitest = install('vitest', '4.1.10', 'vitest', 'vitest.mjs');
    const playwright = install('@playwright/test', '1.61.1', 'playwright', 'cli.js');
    const lock = lockfileOf(manifests);
    writeFileSync(join(checkout, 'pnpm-lock.yaml'), lock);
    mkdirSync(join(checkout, 'node_modules/.pnpm'));
    writeFileSync(
      join(checkout, 'node_modules/.pnpm/lock.yaml'),
      scenario === 'integrity_mismatch'
        ? lock.replace(integrityOf('vitest', '4.1.10'), integrityOf('vitest', '4.1.11'))
        : lock,
    );
    // The other step really can run. Its launcher must never serve this listing.
    assert.equal(bindLaunchers(checkout, [playwright])[0]?.outcome, 'bound');
    assert.equal(
      bindLaunchers(checkout, [vitest])[0]?.outcome,
      scenario === 'matching' || scenario === 'other step' ? 'bound' : scenario,
    );
    const { change, asked } = planned(checkout, folder(t), {
      command: vitest,
      other: playwright,
      listing: scenario === 'other step' ? playwright : vitest,
    });
    const starts: string[][] = [];
    const execution: Execution = async ({ executable, args }) => {
      starts.push([executable, ...args]);
      return ended(0);
    };
    const host = { execution: () => execution } as unknown as Host;
    const profile: Profile = {
      environment: {},
      tools: new Map([['node', { executable: process.execPath, args: ['--no-warnings'] }]]),
    };
    const answer = await countInventory(host, change, profile, ownPlaces(folder(t)));
    const expected = [
      process.execPath,
      '--no-warnings',
      join(checkout, 'node_modules/vitest/vitest.mjs'),
      '--list',
    ];
    const listed = scenario === 'matching';
    assert.deepEqual(starts, listed ? [expected] : []);
    assert.deepEqual(asked, listed ? [['listed']] : [[]]);
    assert.equal(
      answer.outcome === 'answered' && answer.output.steps[0]?.outcome,
      listed ? 'listed' : 'failed',
    );
  });
}

test('a listing whose report path is a link or an alias does not run and has no inventory', async (t) => {
  const checkout = checkoutFolder(t);
  const root = folder(t);
  const { change } = planned(checkout, root);
  let starts = 0;
  const host = {
    execution: () => async () => {
      starts += 1;
      return ended(0);
    },
  } as unknown as Host;
  const profile: Profile = {
    environment: {},
    tools: new Map([['example', { executable: process.execPath, args: [] }]]),
  };
  mkdirSync(join(root, '.temrax'), { recursive: true });
  // The reports folder is a file: the path cannot be written.
  writeFileSync(join(root, '.temrax', 'reports'), 'not a folder');
  const answer = await countInventory(host, change, profile, ownPlaces(folder(t)));
  assert.equal(answer.outcome === 'answered' && answer.output.steps[0]!.outcome, 'failed');
  assert.equal(starts, 0);
});

test('one step named by several groups is one obligation: conflicting facts stop the plan', async () => {
  const draft = {
    label: 'tests',
    class: 'test',
    testKind: 'unit',
    runner: 'node',
    members: ['a.test.mjs'],
    command: { tool: 'node', args: ['--test'], cwd: '.' },
    inputs: [],
    outputs: [],
    resources: [],
    needs: [],
    fixed: false,
    risks: [],
    criteria: [],
  };
  const qualified = { outcome: 'qualified', reason: null };
  const blocked = { outcome: 'blocked', reason: 'runner_unqualified' };
  const adapter = (qualifications: object[]) =>
    ({
      steps: async () => ({
        outcome: 'answered',
        output: {
          steps: qualifications.map((qualification, index) => ({
            group: `group-${index}`,
            step: draft,
            qualification,
            listing: null,
            report: null,
          })),
        },
      }),
      describe: async () => ({ outcome: 'answered', output: { fixed: [] } }),
    }) as unknown as StackAdapter;
  const id = identifyStep(draft as never).id;
  const basePlan = { steps: [{ id }] } as never;
  const selection = { groups: [] } as never;
  for (const order of [
    [qualified, blocked, qualified],
    [blocked, qualified],
  ])
    await assert.rejects(stepFacts(adapter(order), basePlan, selection), (error) => {
      assert.ok(error instanceof PlanStopped);
      assert.equal(error.stop, 'steps_conflicting');
      return true;
    });
  // Agreeing facts of the same step are one obligation, kept as the adapter gave them.
  const facts = await stepFacts(adapter([blocked, blocked]), basePlan, selection);
  assert.deepEqual(facts.get(id)?.qualification, blocked);
});
