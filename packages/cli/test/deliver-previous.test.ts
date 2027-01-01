import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { VerifyResult } from '@temrax/schema/verify-result';
import { previousDelivery, rememberDelivery } from '../src/previous-delivery.ts';
import { verifyPlaces } from '../src/verify-plan.ts';
import { makeHost } from './support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { deliverProject } from './support/deliver-command.ts';
import { setup } from './support/delivery.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('the next delivery reports a lost red answer without authorising or starting extra tests', async (t) => {
  const { world, target, hostFor, row, service } = await setup(t, 'failing-command', true);
  const log = join(world.world.root, 'starts');
  const starts = () => readFileSync(log, 'utf8').trim().split('\n').length;
  const run = () => deliverProject(hostFor([row]), target);
  // The caller did not get the first answer. The next invocation has its own output.
  assert.equal(await run(), EXIT.domainBlocked);
  const before = starts();
  const output = world.world.output;
  assert.doesNotMatch(output.stderr, /previous delivery/i);
  const offset = output.stderr.length;
  assert.equal(await run(), EXIT.domainBlocked);
  const next = output.stderr.slice(offset);
  assert.match(next, /^The previous delivery check for this change failed in "keeps"\.$/mu);
  assert.equal(next.match(/previous delivery/gu)?.length, 1);
  assert.doesNotMatch(next, /PRINTED-MARK|report-slow/u);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).reason, 'red_evidence');
  assert.deepEqual([service.enqueues(), service.advances()], [[], []]);
  assert.ok(starts() - before <= before);
});

test('delivery history stays local to the change, takes the latest outcome and needs an intact result', (t) => {
  const { root } = makeHost(t);
  const places = verifyPlaces(root);
  const change = {
    candidate: { repository: root, git: 'git' },
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    tree: 'c'.repeat(40),
  };
  const record = {
    schemaVersion: 1,
    kind: 'verify-result',
    run: '1'.repeat(64),
    mode: 'required',
    verdict: 'passed',
    reason: null,
    gateValid: true,
    candidate: change.head,
    tree: change.tree,
    base: change.base,
    timing: { startedAt: '2030-01-02T00:00:01Z', endedAt: '2030-01-02T00:00:02Z' },
    counts: { obligations: 1, fresh: 1, reused: 0, passed: 1, failed: 0, blocked: 0, cases: 1 },
    plan: {
      basePlan: '2'.repeat(64),
      scaffold: '3'.repeat(64),
      approval: '4'.repeat(64),
      bound: true,
    },
  } as const;
  function save(result: VerifyResult, failed: string[] = []) {
    const dir = join(places.results, result.run);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'verify-result.json');
    writeFileSync(file, JSON.stringify(result));
    rememberDelivery(places, change, result, { failures: [{ failed }] });
    return file;
  }
  save(record);
  assert.equal(
    previousDelivery(places, change),
    'The previous delivery check for this change passed.',
  );
  for (const field of ['head', 'base', 'tree'])
    assert.equal(previousDelivery(places, { ...change, [field]: 'd'.repeat(40) }), null);
  assert.equal(
    previousDelivery(places, { ...change, candidate: { repository: places.root, git: 'git' } }),
    null,
  );
  const failed = {
    ...record,
    run: '5'.repeat(64),
    verdict: 'failed',
    reason: 'red_evidence',
    gateValid: false,
    counts: { ...record.counts, passed: 0, failed: 1 },
  } as const;
  save(failed, ['\u001b[31mone\ntwo\u001b[0m']);
  assert.equal(
    previousDelivery(places, change),
    'The previous delivery check for this change failed in "one two".',
  );
  save({ ...failed, run: '6'.repeat(64) });
  assert.equal(
    previousDelivery(places, change),
    'The previous delivery check for this change failed without a test name.',
  );
  const file = save({
    ...record,
    run: '7'.repeat(64),
    verdict: 'blocked',
    reason: 'interrupted',
    gateValid: false,
    counts: { ...record.counts, passed: 0, blocked: 1 },
  });
  assert.equal(
    previousDelivery(places, change),
    'The previous delivery check for this change was blocked (interrupted).',
  );
  writeFileSync(file, JSON.stringify(record));
  assert.equal(previousDelivery(places, change), null);
  writeFileSync(file, '{');
  assert.equal(previousDelivery(places, change), null);
});
