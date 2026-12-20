// `temrax doctor --probe-profiles --claude-billing api`: the probe-only path of capture V1. One
// API-billed authentication call and one API-billed run, nothing after them; the key from the
// CLI's credential source, read once before any launch; a missing key refuses before any launch.
// The output carries the probe's class and its diagnostic in closed values.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import test from 'node:test';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { StubCall } from './support/stub-cli.ts';
import { KEY_NAME, makeDoctorWorld as makeWorld, MODEL } from './support/world.ts';
import type { World } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

// An invented key value, built at run time.
const KEY_VALUE = ['invented', 'doctor', 'probe', 'key', '0007'].join('-');

const report = (world: World) => JSON.parse(world.lines.at(-1)!) as DoctorReport;
const find = (doctorReport: DoctorReport, id: string): Check | undefined =>
  doctorReport.checks.find((entry) => entry.id === id);

const args = (world: World, claude: string) => [
  'doctor',
  '--claude',
  claude,
  '--claude-model',
  MODEL,
  '--claude-effort',
  'high',
  '--config-dir',
  world.repository,
];

const kind = (call: StubCall) =>
  call.args.includes('--version')
    ? 'version'
    : call.args.includes('auth') && call.args.includes('status')
      ? 'auth'
      : call.args.includes('--print')
        ? 'run'
        : 'other';

test('A1-10: a missing key refuses before any launch, naming the key only; a wrong value or a missing probe refuses too', async (t) => {
  const world = makeWorld(t);
  const launches: string[] = [];
  const host = {
    ...world.host,
    execution: (slot: string): Execution => {
      launches.push(slot);
      return async () => {
        throw new Error('no launch expected');
      };
    },
  };
  const claude = join(world.root, 'no-client', 'claude');
  const before = world.listing(world.temporary);
  for (const [extra, refusal] of [
    [['--probe-profiles', '--claude-billing', 'api'], 'key_missing'],
    [['--probe-profiles', '--claude-billing', 'subscription'], 'invalid_option'],
    [['--claude-billing', 'api'], 'missing_option'],
  ] as const) {
    assert.equal(await run([...args(world, claude), ...extra], host), EXIT.refused);
    const line = JSON.parse(world.lines.at(-1)!) as { refusal: string; message: string };
    assert.equal(line.refusal, refusal);
    if (refusal === 'key_missing') {
      assert.ok(line.message.includes(KEY_NAME));
      assert.match(line.message, /nothing was called/u);
    }
  }
  assert.deepEqual(launches, []);
  assert.deepEqual(world.listing(world.temporary), before);
});

test(
  'A1-10: --claude-billing api makes one API-billed authentication call and one API-billed run, and the output carries the class and the diagnostic',
  compiledToyOptions(),
  async (t) => {
    for (const rejectCredit of [true, false]) {
      const world = makeWorld(t);
      const stub = claudeStub(join(world.root, 'claude'), {
        billing: 'api',
        answer: 'unused',
        rejectCredit,
      });
      const host = {
        ...world.host,
        environment: { ...world.host.environment, [KEY_NAME]: KEY_VALUE },
      };
      await run(
        [...args(world, stub.executable), '--probe-profiles', '--claude-billing', 'api'],
        host,
      );
      const calls = stub.calls();
      // The model client's launches: the version check doctor always makes, without a key, then
      // exactly the probe's authentication call and run, both with the key; nothing after them.
      assert.deepEqual(calls.map(kind), ['version', 'auth', 'run']);
      assert.deepEqual(
        calls.map((call) => call.key),
        [null, KEY_VALUE, KEY_VALUE],
      );
      // The key reaches the client under the client's own variable only.
      for (const call of calls) assert.ok(!call.names.includes(KEY_NAME));
      const check = find(report(world), 'profile.claude.native');
      assert.equal(check?.detail.billing, 'api');
      if (rejectCredit) {
        assert.equal(check?.status, 'blocked');
        assert.equal(check?.reason, 'probe_failed');
        assert.equal(check?.detail.outcome, 'credit_exhausted');
        assert.deepEqual(check?.detail.diagnostic, {
          authentication: 'matched',
          run: 'failed',
          exit: 'nonzero',
          errorCode: 'billing_error',
          progress: 'none',
          usage: 'absent',
        });
      } else {
        assert.equal(check?.status, 'passed');
        assert.equal(check?.detail.outcome, null);
        assert.deepEqual(check?.detail.diagnostic, {
          authentication: 'matched',
          run: 'completed',
          exit: 'zero',
          errorCode: 'none',
          progress: 'observed',
          usage: 'positive',
        });
      }
      // No key value in the output.
      assert.ok(!world.lines.join('\n').includes(KEY_VALUE));
      // The job record of the probe: no result beside it, the probe's API-billed call, no key.
      const jobRecord = report(world).jobRecord;
      assert.ok(jobRecord !== null && existsSync(jobRecord));
      const text = readFileSync(jobRecord, 'utf8');
      assert.ok(!text.includes(KEY_VALUE) && !text.includes(KEY_NAME));
      const read = parseRouterJobRecord(text);
      assert.equal(read.result, null);
      assert.deepEqual(
        read.probes.map((probe) => [probe.channel, probe.billing, probe.provider, probe.outcome]),
        [['claude-cli', 'api', 'anthropic', rejectCredit ? 'credit_exhausted' : null]],
      );
      assert.deepEqual(
        read.probes[0]!.call?.usage,
        rejectCredit ? null : { inputTokens: 100, outputTokens: 50 },
      );
    }
  },
);

test(
  'A1-10 twin: without --claude-billing the Claude probe runs on the subscription as before, with no key',
  compiledToyOptions(),
  async (t) => {
    const world = makeWorld(t);
    const stub = claudeStub(join(world.root, 'claude'), {
      billing: 'subscription',
      answer: 'unused',
    });
    const host = {
      ...world.host,
      environment: { ...world.host.environment, [KEY_NAME]: KEY_VALUE },
    };
    await run([...args(world, stub.executable), '--probe-profiles'], host);
    const calls = stub.calls();
    assert.deepEqual(calls.map(kind), ['version', 'auth', 'run']);
    assert.ok(calls.every((call) => call.key === null));
    const check = find(report(world), 'profile.claude.native');
    assert.equal(check?.status, 'passed');
    assert.equal(check?.detail.billing, 'subscription');
  },
);
