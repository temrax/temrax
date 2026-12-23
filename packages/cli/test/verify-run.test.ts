// `temrax verify` end to end on an invented project: a whole `plan`, `approve`, `run` through the
// installed adapter, the supervisor and the slots, with the result read back by the telemetry source
// (REQ-VERIFY-021); a run under an approval the store does not hold; the rules taken from the base
// and never from the candidate (claim 11). The command lines are in verify.test.ts, the state of the
// checkout in verify-run-checkout.test.ts, the shared fixtures in support/verify.ts. No network, no
// port; every name and value is invented.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { readPublishedApprovals, storeApproval } from '@temrax/verify';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

test('a team run still needs an approval even when the candidate claims single-user mode', async (t) => {
  const world = verifyWorld(
    t,
    { schemaVersion: 5, ...teamProject },
    {
      ...PROJECT,
      'temrax.config.json': JSON.stringify({ schemaVersion: 5 }),
    },
  );
  assert.equal(await run(['verify', 'run', ...world.shared()], world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'missing_option');
});

test('a full run cannot omit known failures without approval', async (t) => {
  const world = verifyWorld(t);
  const args = ['verify', 'run', ...world.shared(), '--known-failing', 'a'.repeat(64)];
  assert.equal(await run(args, world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'missing_option');
});

test('plan, approve and run: a green run and its result read by telemetry', async (t) => {
  const world = verifyWorld(t);
  assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
  const planned = world.line();
  assert.equal(planned.plan.head, world.candidate);
  assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host), 0);
  const approved = world.line();
  assert.equal(approved.outcome, 'approved');
  assert.equal(approved.scaffold, planned.scaffold);
  assert.deepEqual(
    approved.decisions.map((entry: any) => [entry.group, entry.decision, entry.reason]),
    [['node', 'run', 'broad']],
  );
  assert.deepEqual(approved.growth, {
    initial: approved.scaffold,
    previous: null,
    decision: 'within',
    approver: false,
  });

  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--approval', approved.approval], world.host),
    EXIT.passed,
  );
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks],
    ['passed', null, 'observing', false],
  );
  assert.equal(ran.reuse, 'tier_unqualified');
  assert.deepEqual(ran.counts, {
    obligations: 1,
    fresh: 1,
    reused: 0,
    passed: 1,
    failed: 0,
    blocked: 0,
    cases: 2,
  });
  assert.match(ran.green, /^[0-9a-f]{64}$/u);
  // The result file holds the recorded bytes; the telemetry source reads it as one outcome.
  const bytes = readFileSync(ran.resultFile);
  const result = parseVerifyResult(bytes.toString('utf8'));
  assert.equal(result.candidate, world.candidate);
  const lines = readTelemetryRecord(
    verifyResultSource,
    { bytes },
    {
      stream: 'operational',
      observedAt: '2030-01-01T00:00:00Z',
      context: { delivery: 'TOY.1' },
    },
  );
  const [event] = lines.map((line) => JSON.parse(line));
  assert.equal(event.kind, 'verification_outcome');
  assert.deepEqual(event.source, {
    adapter: 'verify-result',
    adapterVersion: 3,
    clientVersion: null,
    formatVersion: '1',
  });
  assert.deepEqual(
    [event.payload.status, event.payload.complete, event.payload.candidate],
    ['passed', true, world.candidate],
  );
  // The evidence store holds the same bytes under their digest.
  assert.equal(
    readFileSync(join(world.state, 'evidence', ran.recorded.slice(0, 2), ran.recorded)).toString(),
    bytes.toString(),
  );
});

test('a run under an approval the store does not hold is blocked and recorded; required blocks', async (t) => {
  const world = verifyWorld(t, {
    schemaVersion: 4,
    evidence: { verify: { effectLevel: 'required' } },
  });
  const line = ['verify', 'run', ...world.shared(), '--approval', 'e'.repeat(64)];
  assert.equal(await run(line, world.host), EXIT.domainBlocked);
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.stopped],
    ['blocked', 'unbound_plan', 'required', true, 'admission'],
  );
  assert.equal(ran.counts.obligations, 0);
  const result = parseVerifyResult(readFileSync(ran.resultFile, 'utf8'));
  assert.deepEqual(
    [result.plan.bound, result.gateValid, result.schemaVersion, result.reason],
    [false, false, 1, 'unbound_plan'],
  );
  // Nothing ran: the repository's journal folder holds no run.
  const [folder, ...others] = readdirSync(join(world.state, 'journal'));
  assert.deepEqual(others, []);
  assert.deepEqual(readdirSync(join(world.state, 'journal', folder!)), []);
});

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

  const world = project(['example.ts']);
  for (const args of [['plan'], ['approve', ...APPROVE]]) {
    assert.equal(await run(['verify', ...args, ...world.shared()], world.host), EXIT.domainBlocked);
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
});

test('verify run removes newly created empty untracked folders, logs them, and passes a second run', async (t) => {
  const testCode =
    "import { mkdirSync } from 'node:fs';\n" +
    "import test from 'node:test';\n" +
    "test('creates empty tmp dir', () => {\n" +
    "  mkdirSync('leftover/nested', { recursive: true });\n" +
    '});\n';
  const world = verifyWorld(t, { schemaVersion: 4 }, { ...PROJECT, 'test/a.test.mjs': testCode });
  assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host), 0);
  const approval = world.line().approval;
  const stderr: string[] = [];
  const captureHost = {
    ...world.host,
    output(stream: 'stdout' | 'stderr', chunk: Uint8Array) {
      if (stream === 'stderr') stderr.push(Buffer.from(chunk).toString('utf8'));
      world.host.output(stream, chunk);
    },
  };
  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--approval', approval], captureHost),
    EXIT.passed,
  );
  const first = world.line();
  assert.equal(first.outcome, 'passed');
  assert.deepEqual(first.removedEmptyFolders, ['leftover/nested', 'leftover']);
  assert.equal(existsSync(join(world.repository, 'leftover')), false);
  assert.match(
    stderr.join(''),
    /Removed empty folders left by the run: leftover\/nested, leftover/u,
  );
  // A second run immediately after passes cleanly without dirty_tree.
  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--approval', approval], captureHost),
    EXIT.passed,
  );
  assert.equal(world.line().outcome, 'passed');
  assert.equal(existsSync(join(world.repository, 'leftover')), false);
});
