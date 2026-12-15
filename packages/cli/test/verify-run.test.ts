// `temrax verify` end to end on an invented project: a whole `plan`, `approve`, `run` through the
// installed adapter, the supervisor and the slots, with the result read back by the telemetry source
// (REQ-VERIFY-021); a run under an approval the store does not hold; the rules taken from the base
// and never from the candidate (claim 11). The command lines are in verify.test.ts, the shared
// fixtures in support/verify.ts. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';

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
  assert.deepEqual([result.plan.bound, result.gateValid], [false, false]);
  // Nothing ran: the repository's journal folder holds no run.
  const [folder, ...others] = readdirSync(join(world.state, 'journal'));
  assert.deepEqual(others, []);
  assert.deepEqual(readdirSync(join(world.state, 'journal', folder!)), []);
});

test('claim 11: the configuration of the candidate steers neither the plan nor the run', async (t) => {
  // The candidate asks for a static check and an observing run; the base (required, no check)
  // decides, and a change of rules together with product code is refused at admission.
  const world = verifyWorld(
    t,
    {
      schemaVersion: 5,
      review: { required: [{ role: 'review', paths: ['example.ts'] }] },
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
  assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
  assert.deepEqual(world.line().plan.checks, []);
  assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host), 0);
  const approval = world.line().approval;
  const line = ['verify', 'run', ...world.shared(), '--approval', approval];
  assert.equal(await run(line, world.host), EXIT.domainBlocked);
  const ran = world.line();
  assert.deepEqual(
    [ran.outcome, ran.reason, ran.mode, ran.blocks, ran.admission.reason],
    ['blocked', 'unbound_plan', 'required', true, 'mixed_change'],
  );
  assert.deepEqual(ran.admission.rules, ['temrax.config.json']);
});
