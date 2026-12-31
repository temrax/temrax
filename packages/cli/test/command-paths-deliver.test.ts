import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const reason = 'No changed path matched this command.';

test('deliver explains omissions on a fresh run, on reuse, and in local gate refs without leaking to GitHub', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'scoped');
  const deliver = async () => {
    const exit = await deliverProject(hostFor([row]), target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(line.skippedCommands, [{ name: 'node-2', reason }]);
    return line;
  };
  const first = await deliver();
  const second = await deliver();
  assert.equal(first.green, second.green);
  assert.equal(readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length, 1);

  // V60-10: local gate report blob names the omitted command and reason; decision stays v1; zero GitHub leak.
  const decisionDigest = first.decision.digest as string;
  const decisionBlob = git(world.work, ['show', `refs/temrax/decisions:${decisionDigest}`]);
  const decisionRecord = parseGovernanceRecord(decisionBlob, 'gate-decision');
  assert.equal(decisionRecord.schemaVersion, 1);
  const reportBlob = git(world.work, [
    'cat-file',
    'blob',
    `refs/temrax/reports/${row.number}:${decisionDigest}.md`,
  ]);
  assert.match(reportBlob, /- Skipped `node-2`\. No changed path matched this command\./u);
  assert.doesNotMatch(reportBlob, /- Skipped `node`\./u);
  const githubTraffic = JSON.stringify(service.calls);
  assert.ok(!githubTraffic.includes('Skipped `node-2`'), githubTraffic);
  assert.ok(!githubTraffic.includes(reason), githubTraffic);

  // V60-06: broadening the branch to touch slow/ prevents reuse of the web-only green record and runs both.
  mkdirSync(join(world.work, 'slow'), { recursive: true });
  writeFileSync(join(world.work, 'slow', 'b.ts'), 'export const b = 1;\n');
  git(world.work, ['add', 'slow/b.ts']);
  git(world.work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Touch slow']);
  row.head = git(world.work, ['rev-parse', 'HEAD']);
  const broadenedHost = hostFor([row]);
  const broadenedExit = await deliverProject(
    broadenedHost,
    await project(broadenedHost, world.work, gitPath()),
  );
  const broadenedLine = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(broadenedExit, EXIT.passed, JSON.stringify(broadenedLine));
  assert.equal('skippedCommands' in broadenedLine, false);
  assert.equal(readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length, 3);
});
