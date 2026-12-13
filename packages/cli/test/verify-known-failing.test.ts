import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { approve, marker, markerWorld } from './support/verify-marker.ts';

// One real adapter, two commits. The first and second reports have identical totals.
const suite = (swap: boolean) =>
  [
    "import test from 'node:test';",
    "const fail=()=>{throw Error('toy')};",
    "test('still red',fail);",
    swap ? "test('first',()=>{});" : "test('first',fail);",
    swap ? "test('second',fail);" : "test('second',()=>{});",
    swap ? "test.skip('later',()=>{});" : "test('later',fail);",
    swap ? "test('new',fail);" : "test.skip('new',()=>{});",
  ].join('\n');

test('a red aggregate proposes only observed failures and a listed person approves for the tested commit', async (t) => {
  const world = markerWorld(t, suite(false), {
    schemaVersion: 5,
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: { approvers: ['Toy-Owner'] },
  });
  world.git(['config', 'temrax.account', 'toy-owner']);
  const approval = await approve(world);
  let shown = '';
  const host = {
    ...world.host,
    terminal: () => ({
      show: (text: string) => {
        shown = text;
      },
      ask: async () => 'yes',
    }),
  };
  const status = await run(
    [
      'verify',
      'aggregate',
      ...world.shared(),
      '--approval',
      approval,
      '--assign-candidate',
      world.candidate,
      '--refresh-known-failing',
    ],
    host,
  );
  const aggregate = world.line();
  assert.equal(status, EXIT.domainBlocked, JSON.stringify(aggregate));
  assert.equal(aggregate.verdict, 'failed', JSON.stringify(aggregate));
  assert.equal((await marker(world))?.lastGreen, null);
  assert.equal(aggregate.refresh.proposal.base, world.candidate);
  assert.deepEqual(JSON.parse(shown).failures, aggregate.refresh.proposal.failures);
  assert.equal(aggregate.refresh.proposal.failures.length, 3);
  assert.match(aggregate.refresh.digest, /^[0-9a-f]{64}$/u);

  writeFileSync(join(world.repository, 'test/a.test.mjs'), suite(true));
  world.git(['commit', '-am', 'Trade outcomes']);
  const next = await approve(world, world.candidate);
  const code = await run(
    [
      'verify',
      'run',
      ...world.shared(world.candidate),
      '--approval',
      next,
      '--known-failing',
      aggregate.refresh.digest,
    ],
    host,
  );
  const actual = world.line();
  assert.equal(code, EXIT.domainBlocked, JSON.stringify(actual));
  assert.equal(actual.verdict, 'failed', JSON.stringify(actual));
  assert.equal(actual.green, null);
  assert.deepEqual(actual.obligations[0].cases, aggregate.obligations[0].cases);
  assert.deepEqual(
    actual.observations.map((row: { observation: string }) => row.observation).sort(),
    ['expected', 'failed', 'failed', 'recovered'],
  );
});
