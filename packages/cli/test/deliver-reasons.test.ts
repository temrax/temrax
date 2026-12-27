// What a delivery that stops says: where, why and what to do next. Flaky retries and empty
// commits are in deliver-reasons-flaky.test.ts; checkout and admission reasons are in
// deliver-reasons-checkout.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { gitPath } from './support/world.ts';

/** What `temrax verify run` says of the project that a delivery has just stopped in. */
async function verified(world: Awaited<ReturnType<typeof setup>>['world']) {
  const place = ['--repository', world.work, '--base', world.base, '--git', gitPath()];
  await run(['verify', 'run', ...place], world.host);
  return world.last();
}

test('a stopped delivery says where, why and what to do next', async (t) => {
  const stopped = async (mode: 'red' | 'unread' | 'untested') => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
    // What the answer names stays here: no failed test and no place on this computer goes to GitHub.
    const sent = JSON.stringify(service.calls);
    assert.ok(!sent.includes('fails') && !sent.includes('results'), sent);
    const answer = world.last();
    // A verification of the same project gives the same reason.
    assert.equal((await verified(world)).reason, answer.reason);
    return answer;
  };
  const { failures, ...red } = await stopped('red');
  assert.deepEqual(red, {
    ...{ command: 'deliver', exit: EXIT.domainBlocked, outcome: 'blocked' },
    ...{ stage: 'execution', reason: 'red_evidence', hint: cures.redTest },
  });
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0].failed, ['fails']);
  assert.ok(isAbsolute(failures[0].details));
  // The stored report holds the message the test gave.
  assert.match(readFileSync(failures[0].details, 'utf8'), /Error: failed/u);

  const unread = await stopped('unread');
  assert.deepEqual([unread.stage, unread.reason], ['plan', 'adapter_refused']);
  assert.deepEqual(unread.detail.runners, [{ runner: 'node', reason: 'script_unread' }]);
  assert.equal(unread.detail.hint, cures.scriptUnread);
  const untested = await stopped('untested');
  assert.deepEqual([untested.stage, untested.reason], ['plan', 'adapter_refused']);
  assert.deepEqual(untested.detail.runners, []);
  assert.equal(untested.detail.hint, cures.noNodeTest);
});
