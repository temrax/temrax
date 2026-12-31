// Claim 11: the configuration of the candidate steers neither the plan nor the run.
// The other end-to-end runs are in verify-run.test.ts, the shared fixtures in support/verify.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readPublishedApprovals, storeApproval } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

// Model an approval from before the early guard. Use the actual plan, inventory and
// environment of this checkout. The same record construction must admit the unmixed twin.
async function priorApproval(world: ReturnType<typeof verifyWorld>) {
  const store = { repository: world.repository, git: gitPath(), ref: 'refs/temrax/approvals' };
  const { records } = await readPublishedApprovals(store);
  const contract = records.find((r) => r.kind === 'contract-head')!;
  const basePlan = records.find((r) => r.kind === 'base-plan')!;
  const scaffold = records.find((r) => r.kind === 'plan-scaffold')!;
  return storeApproval(store, {
    contract: contract.record,
    basePlan: basePlan.record,
    scaffold: scaffold.record,
    approval: {
      schemaVersion: 1,
      kind: 'plan-approval',
      mode: 'single-user',
      binding: scaffold.record.binding,
      scaffold: scaffold.digest,
      approver: { role: 'architect', profile: 'example-architect' },
      growth: { initial: scaffold.digest, previous: null, decision: 'within', approver: null },
      decisions: [
        {
          group: 'node',
          decision: 'run',
          reason: 'broad',
          evidence: [{ path: 'package.json', line: 1 }],
        },
      ],
      approvedAt: new Date().toISOString(),
    },
  });
}

test('claim 11: the configuration of the candidate steers neither the plan nor the run', async (t) => {
  const project = (paths: string[]) =>
    verifyWorld(
      t,
      {
        schemaVersion: 5,
        review: { required: [{ role: 'review', paths }] },
        evidence: { verify: { effectLevel: 'required' } },
      },
      {
        ...PROJECT,
        'temrax.config.json': JSON.stringify({
          schemaVersion: 4,
          evidence: { verify: { effectLevel: 'observing' }, stack: { checks: ['lint'] } },
        }),
      },
    );
  const checkRule = async () => {
    const rule = project(['other.ts']);
    assert.equal(await run(['verify', 'plan', ...rule.shared()], rule.host), EXIT.passed);
    assert.deepEqual(rule.line().plan.checks, []);
    assert.equal(
      await run(['verify', 'approve', ...rule.shared(), ...APPROVE], rule.host),
      EXIT.passed,
    );
    const valid = await priorApproval(rule);
    assert.equal(
      await run(['verify', 'run', ...rule.shared(), '--approval', valid], rule.host),
      EXIT.passed,
      JSON.stringify(rule.line()),
    );
    assert.equal(rule.line().mode, 'required');
  };

  const checkMixed = async () => {
    const world = project(['example.ts']);
    for (const args of [['plan'], ['approve', ...APPROVE]]) {
      assert.equal(
        await run(['verify', ...args, ...world.shared()], world.host),
        EXIT.domainBlocked,
      );
      assert.deepEqual(world.line().admission, {
        outcome: 'refused',
        reason: 'mixed_change',
        rules: ['temrax.config.json'],
        product: ['example.ts'],
      });
    }
    // The full-selection path stores a counted scaffold but cannot run a mixed step.
    assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.domainBlocked);
    assert.equal(world.line().admission.reason, 'mixed_change');
    const approval = await priorApproval(world);
    const line = ['verify', 'run', ...world.shared(), '--approval', approval];
    assert.equal(await run(line, world.host), EXIT.domainBlocked);
    const ran = world.line();
    assert.deepEqual(
      [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.admission.reason],
      ['blocked', 'unbound_plan', 'required', true, 'mixed_change'],
    );
    assert.deepEqual(ran.admission.rules, ['temrax.config.json']);
    assert.equal(ran.counts.fresh, 0);
  };

  await Promise.all([checkRule(), checkMixed()]);
});
