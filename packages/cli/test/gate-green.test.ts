// `temrax gate` end to end on a real green record (REQ-GATE-001, -009): `temrax verify approve` and
// `run` of an invented project in the worktree at the head, the owner's acceptance through
// `temrax gate accept`, then the gate. Green merges exactly the head; a stale base is refused by the
// adapter and merges nothing; an observing gate would merge and merges nothing. The verify run
// starts the stack adapter and the test runner through the supervisor, so this file runs in CI.
// Projects, accounts and records are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import { ownCheckout } from '../src/checkout-owner.ts';
import type { Host, Terminal } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { screens } from '../../gate/test/support/world.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { APPROVER, gateWorld, git } from './support/gate-world.ts';
import type { GateWorld } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const DIGEST = /^[0-9a-f]{64}$/u;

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

async function greenWorld(
  t: Parameters<typeof gateWorld>[0],
  gateEffect: 'observing' | 'required',
): Promise<GateWorld> {
  return gateWorld(t, { config: config(gateEffect), files: VERIFIED_PROJECT, contract });
}

/** `temrax verify approve` and `run` in the checkout at the head; answers the green record. */
async function verifyGreen(world: GateWorld): Promise<string> {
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
async function acceptScreens(world: GateWorld): Promise<void> {
  const terminal: Terminal = { show: () => undefined, ask: async () => APPROVER };
  const host: Host = { ...world.host, terminal: () => terminal };
  assert.equal(
    await world.run(world.acceptArgs(['--surface', 'screens']), host),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
}

function withGreen(world: GateWorld, green: string): string[] {
  const args = world.gateArgs();
  args[args.indexOf('--green') + 1] = green;
  return args;
}

test('a single-user run without a contract or approval supplies every receipt to the gate', async (t) => {
  const world = await greenWorld(t, 'required');
  const args = [
    'verify',
    'run',
    '--repository',
    world.checkout,
    '--base',
    world.base,
    '--git',
    gitPath(),
  ];
  assert.equal(await world.run(args), EXIT.passed, JSON.stringify(world.last()));
  const { green, counts } = world.last();
  assert.match(green, DIGEST);
  assert.ok(counts.obligations > 0);
  assert.equal(counts.fresh, counts.obligations);
  assert.equal(counts.passed, counts.obligations);
  const gate = withGreen(world, green);
  gate.splice(gate.indexOf('--contract'), 2);
  // While a verification owns the checkout, the gate neither judges in it nor merges.
  const beside = await ownCheckout(world.host, world.checkout, async () => ({
    exit: await world.run(gate),
    refusal: world.last().refusal,
  }));
  assert.deepEqual(beside, { exit: EXIT.refused, refusal: 'checkout_busy' });
  assert.equal(world.main(), world.base);
  assert.equal(await world.run(gate), EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.main(), world.head);
});

test('green: a verified, accepted delivery merges exactly its head through the gate', async (t) => {
  const world = await greenWorld(t, 'required');
  const green = await verifyGreen(world);
  // Twin first: without the acceptance the gate blocks and nothing merges.
  assert.equal(await world.run(withGreen(world, green)), EXIT.domainBlocked);
  const blocked = world.last();
  assert.deepEqual(
    blocked.decision.reasons.map((reason: { code: string }) => reason.code),
    ['acceptance_missing'],
  );
  assert.equal(world.main(), world.base);
  await acceptScreens(world);
  assert.equal(await world.run(withGreen(world, green)), EXIT.passed, JSON.stringify(world.last()));
  const merged = world.last();
  assert.equal(merged.outcome, 'merged');
  assert.equal(merged.decision.decision, 'merge');
  assert.deepEqual(merged.decision.reasons, []);
  assert.deepEqual(merged.merge, { outcome: 'merged', state: 'merged' });
  assert.equal(world.main(), world.head);
  assert.equal(merged.tree, git(world.bare, ['rev-parse', `${world.head}^{tree}`]));
});

test('stale base: main moved after the decision basis, the adapter refuses and nothing merges', async (t) => {
  const world = await greenWorld(t, 'required');
  const green = await verifyGreen(world);
  await acceptScreens(world);
  // Another delivery lands first.
  const other = world.commitOn(
    world.base,
    { 'src/other.ts': 'export const other = 1;\n' },
    'Other',
  );
  git(world.work, ['push', '--quiet', world.bare, `${other}:refs/heads/main`]);
  assert.equal(await world.run(withGreen(world, green)), EXIT.domainBlocked);
  const line = world.last();
  assert.equal(line.outcome, 'merge_refused');
  assert.equal(line.decision.decision, 'merge');
  assert.deepEqual(line.merge, { refused: 'stale_base' });
  assert.equal(world.main(), other);
  assert.equal((await world.vcs.read(7)).state, 'ready');
});

test('an observing gate with a green, accepted delivery would merge and merges nothing', async (t) => {
  const world = await greenWorld(t, 'observing');
  const green = await verifyGreen(world);
  await acceptScreens(world);
  assert.equal(await world.run(withGreen(world, green)), EXIT.passed);
  const line = world.last();
  assert.equal(line.outcome, 'observed');
  assert.equal(line.decision.decision, 'would-merge');
  assert.deepEqual(line.decision.disclosures, ['observing-no-merge-guarantee']);
  assert.equal(line.merge, null);
  assert.equal(world.main(), world.base);
});
