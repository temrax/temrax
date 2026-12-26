// What a delivery that stops says: where, why and what to do next. Flaky retries and empty
// commits are in deliver-reasons-flaky.test.ts; checkout and admission reasons are in
// deliver-reasons-checkout.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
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

test('V1.127 Part A: merged delivery starts with message, env hint fires only for env failures, and terminal notice stays quiet for programs', async (t) => {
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

  // Second delivery without a terminal (`terminal: () => null` and `terminal: undefined`): quiet stderr.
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
    assert.deepEqual(silentStderr, []);
  }

  // 2. Red delivery with an env-dependent failure includes environmentHint in its own field; plain failure omits it.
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
  assert.equal(envStopped.hint, cures.redTest);
  assert.equal(envStopped.environmentHint, cures.redTestEnvironment);
  assert.doesNotMatch(JSON.stringify(envStopped), /is merged into/u);
});

test('V1.127 Part A Row 9: combined two-case non-main delivery puts plural message first on fresh and reused green runs with one interactive notice', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'pass', 'develop');
  writeFileSync(
    join(world.work, 'test', 'a.test.mjs'),
    [
      "import test from 'node:test';",
      "test('first passing case', () => {});",
      "test('second passing case', () => {});",
    ].join('\n') + '\n',
  );
  git(world.work, ['add', '--all']);
  git(world.work, ['commit', '--quiet', '--message', 'Add two passing cases']);
  row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
  const nextTarget = { ...target, head: row.head };

  const terminalLines: string[] = [];
  const events: string[] = [];
  const baseInteractiveHost = hostFor([row]);
  const interactiveHost = {
    ...baseInteractiveHost,
    execution: (slot: string) => {
      const inner = baseInteractiveHost.execution(slot);
      return async (request: Parameters<typeof inner>[0]) => {
        events.push('execute');
        return inner(request);
      };
    },
    terminal: () => ({
      show: (text: string) => {
        assert.equal(
          events.includes('execute'),
          false,
          'start notice must be shown before first execution',
        );
        events.push('show');
        terminalLines.push(text);
      },
      ask: async () => assert.fail('deliver never prompts'),
    }),
  };
  assert.equal(
    await deliverProject(interactiveHost, nextTarget),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const fresh = world.last();
  assert.equal(Object.keys(fresh)[0], 'message');
  assert.equal(
    fresh.message,
    `All 2 tests passed on commit ${row.head.slice(0, 7)}. Pull request #${row.number} is merged into develop.`,
  );
  assert.deepEqual(fresh.report, {
    status: 'reported',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(terminalLines, [cures.deliveryStartNotice]);
  assert.equal(events[0], 'show');
  assert.ok(events.includes('execute'), 'expected verification execution after start notice');

  // Reused green delivery without a terminal preserves the exact first-field plural non-main message quietly.
  const silentStderr: string[] = [];
  const quietHost = {
    ...hostFor([row]),
    terminal: () => null,
    output: (channel: string, bytes: Uint8Array) => {
      if (channel === 'stderr') silentStderr.push(String(bytes));
    },
  };
  assert.equal(
    await deliverProject(quietHost, nextTarget),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const reused = world.last();
  assert.equal(Object.keys(reused)[0], 'message');
  assert.equal(reused.message, fresh.message);
  assert.deepEqual(reused.report, {
    status: 'repeated',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(silentStderr, []);
});
