// What a delivery that stops says: where, why and what to do next. Flaky retries and empty
// commits are in deliver-reasons-flaky.test.ts; checkout and admission reasons are in
// deliver-reasons-checkout.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { EARLIER_GREEN } from './support/earlier-run.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
    ...{ stage: 'execution', reason: 'red_evidence', hint: withLeftRunning(cures.redTest) },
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

test('V1.127 Part A: merged delivery starts with message, red delivery names no environment guess, and terminal notice stays quiet for programs', async (t) => {
  // 1. Merged delivery puts `message` first on fresh run and reused green run; terminal notice prints only when a terminal exists.
  const { world, target, row, hostFor } = await setup(t);
  const terminalLines: string[] = [];
  const withTerminal = {
    ...hostFor([row]),
    terminal: () => ({
      show: (text: string) => terminalLines.push(text),
      ask: async () => assert.fail('deliver never prompts'),
    }),
  };
  assert.equal(
    await deliverProject(withTerminal, target),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const first = world.last();
  assert.equal(Object.keys(first)[0], 'message');
  assert.equal(
    first.message,
    `1 test passed on commit ${row.head.slice(0, 7)}. Pull request #${row.number} is merged into main.`,
  );
  assert.deepEqual(first.report, {
    status: 'reported',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(terminalLines, [cures.deliveryStartNotice]);

  // Second delivery without a terminal (`terminal: () => null` and `terminal: undefined`): standard
  // error has only how the earlier run ended.
  for (const terminal of [() => null, undefined] as const) {
    const silentStderr: string[] = [];
    const silentHost = {
      ...hostFor([row]),
      ...(terminal === undefined ? { terminal: undefined } : { terminal }),
      output: (channel: string, bytes: Uint8Array) => {
        if (channel === 'stderr') silentStderr.push(String(bytes));
      },
    };
    assert.equal(
      await deliverProject(silentHost, target),
      EXIT.passed,
      JSON.stringify(world.last()),
    );
    const second = world.last();
    assert.equal(Object.keys(second)[0], 'message');
    assert.equal(second.message, first.message);
    assert.deepEqual(second.report, {
      status: 'repeated',
      where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
    });
    assert.equal(silentStderr.length, 1);
    assert.match(silentStderr[0]!, EARLIER_GREEN);
  }

  // 2. Red delivery gives cures.redTest without guessing about the environment and never says merged.
  const envWorld = await setup(t, 'red');
  writeFileSync(
    join(envWorld.world.work, 'test', 'a.test.mjs'),
    "import test from 'node:test';\ntest('needs env', () => { throw new Error('DATABASE_URL is not set'); });\n",
  );
  git(envWorld.world.work, ['add', '--all']);
  git(envWorld.world.work, ['commit', '--quiet', '--message', 'Env failure']);
  envWorld.row.head = git(envWorld.world.work, ['rev-parse', 'HEAD']).trim();
  assert.equal(
    await deliverProject(envWorld.hostFor([envWorld.row]), {
      ...envWorld.target,
      head: envWorld.row.head,
    }),
    EXIT.domainBlocked,
  );
  const envStopped = envWorld.world.last();
  assert.equal(envStopped.hint, withLeftRunning(cures.redTest));
  assert.equal('environmentHint' in envStopped, false);
  assert.doesNotMatch(JSON.stringify(envStopped), /is merged into/u);
});
