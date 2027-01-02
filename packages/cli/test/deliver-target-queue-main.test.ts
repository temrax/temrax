import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { setup } from './support/delivery.ts';
import { holding } from './support/test-command.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a project with its own test command goes into the merge queue of main, and a red one does not', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command', true);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'enqueued');
  // The queue gets exactly the verified head, and nothing moves main directly.
  assert.deepEqual(
    service.enqueues().map((call) => call.variables.head),
    [world.head],
  );
  assert.deepEqual(service.advances(), []);
  // The queue takes no branch that is behind main, not even with an unrelated change.
  row.base = world.commitOn(world.base, { 'docs/other.md': 'Unrelated.\n' }, 'Unrelated change');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(deliverProject(hostFor([row]), target), {
    code: 'base_changed',
    message: /behind main.*git fetch origin", then "git merge origin\/main"/u,
  });
  assert.equal(service.enqueues().length, 1);

  const red = await setup(t, 'failing-command', true);
  assert.equal(await deliverProject(red.hostFor([red.row]), red.target), EXIT.domainBlocked);
  const stopped = JSON.parse(red.world.world.lines.at(-1)!);
  assert.equal(stopped.outcome, 'blocked');
  assert.ok(!JSON.stringify(stopped).includes('PRINTED-MARK'));
  assert.deepEqual(
    stopped.commands.map((command: { failed: string[] }) => command.failed),
    [[], ['keeps']],
  );
  assert.deepEqual([red.service.enqueues(), red.service.advances()], [[], []]);
  // What the command printed stays on this computer, and the answer says where.
  const { output } = stopped.commands[1];
  assert.equal(readFileSync(output, 'utf8'), 'PRINTED-MARK');
  const sent = JSON.stringify(red.service.calls);
  assert.ok(!['PRINTED-MARK', 'output-', 'report-'].some((text) => sent.includes(text)), sent);
  assert.equal(stopped.commands[1].reports.length, 1);
  const refs = git(red.world.work, ['for-each-ref', '--format=%(refname)', 'refs/temrax']);
  assert.match(refs, /^refs\/temrax\/approvals$/mu);
  // Git answers 1 when no record of any of these refs holds the text.
  assert.throws(() => git(red.world.work, ['grep', 'PRINTED-MARK', ...refs.trim().split('\n')]), {
    status: 1,
  });
  // Nor does an older commit of these refs or a message of one.
  const past = git(red.world.work, ['log', '--patch', '--format=%B', '--glob=refs/temrax/*']);
  assert.ok(past.length > 0 && !past.includes('PRINTED-MARK'));
  // Neither do the events and the report of an observation, which reads the result of the run.
  const { home, root } = red.world.world;
  const store = join(root, 'observed');
  mkdirSync(store);
  git(red.world.work, ['update-ref', 'refs/heads/main', red.world.base]);
  const results = join(home, '.temrax', 'state', 'verify', 'results');
  const observe = ['observe', '--repository', red.world.work, '--main', 'refs/heads/main'];
  const options = [...observe, '--root', store, '--verify-results', results];
  assert.equal(await run(options, red.world.host), EXIT.passed, red.world.world.lines.at(-1));
  const observed = JSON.parse(red.world.world.lines.at(-1)!);
  const report = JSON.parse(readFileSync(observed.reportJson, 'utf8'));
  const [source] = report.run.sources.filter(
    (entry: { adapter: string }) => entry.adapter === 'verify-result',
  );
  assert.equal(source.read, 1);
  for (const text of ['PRINTED-MARK', 'output-slow', 'report-slow'])
    assert.deepEqual(holding(store, text), [], text);
  assert.deepEqual(holding(home, 'PRINTED-MARK'), [output]);
  assert.deepEqual([stopped.stage, stopped.reason], ['execution', 'red_evidence']);
  assert.equal(stopped.hint, withLeftRunning(cures.redTestOfCommand));
});
