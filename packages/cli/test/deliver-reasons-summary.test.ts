// What a delivery that stops says: where, why and what to do next. Flaky retries and empty
// commits are in deliver-reasons-flaky.test.ts; checkout and admission reasons are in
// deliver-reasons-checkout.test.ts.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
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

  // Reused green delivery without a terminal preserves the exact first-field plural non-main message,
  // and standard error has only how the earlier run ended.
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
  assert.equal(silentStderr.length, 1);
  assert.match(silentStderr[0]!, EARLIER_GREEN);
});
