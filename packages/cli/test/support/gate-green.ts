// The real green record of gate-green.test.ts and gate-green-unmerged.test.ts: `temrax verify
// approve` and `run` of an invented project in the worktree at the head, and the owner's acceptance
// through `temrax gate accept`. The verify run starts the stack adapter and the test runner through
// the supervisor, so these files run in CI. Projects, accounts and records are invented.
import assert from 'node:assert/strict';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import type { Host, Terminal } from '../../src/host.ts';
import { EXIT } from '../../src/outcome.ts';
import { screens } from '../../../gate/test/support/world.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { APPROVER, gateWorld } from './gate-world.ts';
import type { GateWorld } from './gate-world.ts';
import { gitPath } from './world.ts';

export const DIGEST = /^[0-9a-f]{64}$/u;

/** The delivery's contract: no risk tag, no criterion, the screens surface. */
const contract = parseVerifyRecord(
  JSON.stringify({
    schemaVersion: 2,
    kind: 'contract-head',
    package: 'demo',
    scope: 'repository',
    risks: [],
    criteria: [],
    protective: false,
    surfaces: [screens],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: null },
  }),
  'contract-head',
) as ContractHeadV2;

/** A gate that requires no review role, and verify in required mode so its green record counts. */
const config = (gateEffect: 'observing' | 'required') => ({
  required: [],
  gateEffect,
  extra: { evidence: { verify: { effectLevel: 'required' } } },
});

export async function greenWorld(
  t: Parameters<typeof gateWorld>[0],
  gateEffect: 'observing' | 'required',
): Promise<GateWorld> {
  return gateWorld(t, { config: config(gateEffect), files: VERIFIED_PROJECT, contract });
}

/** `temrax verify approve` and `run` in the checkout at the head; answers the green record. */
export async function verifyGreen(world: GateWorld): Promise<string> {
  const shared = [
    '--repository',
    world.checkout,
    '--base',
    world.base,
    '--contract',
    world.contractFile,
    '--git',
    gitPath(),
  ];
  const approve = [
    'verify',
    'approve',
    ...shared,
    '--approver-profile',
    'example-architect',
    '--evidence',
    'package.json:1',
  ];
  assert.equal(await world.run(approve), EXIT.passed, JSON.stringify(world.last()));
  const approval = world.last().approval as string;
  const run = ['verify', 'run', ...shared, '--approval', approval];
  assert.equal(await world.run(run), EXIT.passed, JSON.stringify(world.last()));
  const green = world.last().green as string;
  assert.match(green, DIGEST);
  return green;
}

/** The owner accepts the screens surface at the head through the terminal. */
export async function acceptScreens(world: GateWorld): Promise<void> {
  const terminal: Terminal = { show: () => undefined, ask: async () => APPROVER };
  const host: Host = { ...world.host, terminal: () => terminal };
  assert.equal(
    await world.run(world.acceptArgs(['--surface', 'screens']), host),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
}

export function withGreen(world: GateWorld, green: string): string[] {
  const args = world.gateArgs();
  args[args.indexOf('--green') + 1] = green;
  return args;
}
