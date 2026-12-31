import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { printedPath } from '../src/printed-path.ts';
import { accountHome } from './support/account-home.ts';
import { decided, deliver, pullRule, typed } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { ruleInMemory } from './support/protected-rows.ts';
import { git } from './support/gate-world.ts';
import { branchRules, classicRule } from '../../vcs-github/test/support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a change that does not pass is stopped as before, whatever the rules are', async (t) => {
  const red = await setup(t, 'red');
  accountHome(t, red.world.host.home);
  red.remote.rules = pullRule('SQUASH');
  assert.equal(await deliver(red), EXIT.domainBlocked);
  const line = red.world.last();
  assert.equal(line.outcome, 'blocked');
  assert.equal(line.next, undefined);
  assert.doesNotMatch(JSON.stringify(line), /Nothing has landed yet/u);

  // Another account cannot be told what a hidden protection asks, and a draft is none of its business.
  const at = await setup(t);
  at.remote.rules = { ...branchRules([], classicRule()), branchProtectionRule: null };
  assert.equal(await deliver(at), EXIT.passed);
  assert.equal(at.world.last().outcome, 'verified');
  at.remote.rules = { ...branchRules(), rules: { totalCount: 2, nodes: [] } };
  const partial = await ruleInMemory(t, at);
  assert.equal(partial.exit, EXIT.passed);
  assert.equal(partial.outcome, 'verified');
  at.remote.rules = { ...branchRules(), rules: { totalCount: 1 } };
  assert.equal(await deliver(at), EXIT.jobBlocked);
  assert.equal(at.world.last().merge.refused, 'invalid_record');
  assert.deepEqual([...red.service.advances(), ...at.service.advances()], []);

  // Mid-run repository rename or transfer refuses without handing over or writing to GitHub.
  const moved = await setup(t);
  accountHome(t, moved.world.host.home);
  moved.remote.rules = pullRule('SQUASH');
  moved.onLanding(() => {
    moved.remote.name = 'other-org/example-repo';
  });
  assert.equal(await deliver(moved), EXIT.jobBlocked);
  const movedLine = moved.world.last();
  assert.equal(movedLine.outcome, 'merge_refused');
  assert.equal(movedLine.merge.refused, 'wrong_target');
  assert.equal(movedLine.next, undefined);
  assert.doesNotMatch(JSON.stringify(movedLine), /Nothing has landed yet/u);
  assert.deepEqual(moved.service.advances(), []);

  // A missing required review blocks under branch protection with no next.merge, zero writes and no merge decision.
  const reviewed = await setup(t, 'reviewed');
  accountHome(t, reviewed.world.host.home);
  reviewed.remote.rules = pullRule('SQUASH');
  assert.equal(await deliver(reviewed), EXIT.domainBlocked);
  const revLine = reviewed.world.last();
  assert.equal(revLine.outcome, 'blocked');
  assert.equal(revLine.decision?.decision, 'block');
  assert.ok(
    revLine.decision?.reasons?.some(
      (r: { code: string; role: string }) => r.code === 'assignment_missing' && r.role === 'review',
    ),
    JSON.stringify(revLine),
  );
  assert.equal(revLine.next, undefined);
  assert.doesNotMatch(JSON.stringify(revLine), /Nothing has landed yet/u);
  assert.deepEqual(reviewed.service.advances(), []);
  assert.equal(
    decided(reviewed).filter((r: { decision: string }) => r.decision === 'merge').length,
    0,
  );
});

test('a printed path is one word in the shell of this system, and any other is not printed', () => {
  const isWindows = process.platform === 'win32';
  const inRoot = (path: string) => (isWindows ? `C:\\${path.replaceAll('/', '\\')}` : `/${path}`);
  for (const path of ['work/shop', 'work/my shop', 'büro/shop_2.0-b'].map(inRoot))
    assert.equal(resolve(typed(`temrax ${printedPath(path, process.platform)}`)[0]!), path);
  for (const sign of '!$%&`\'"^()[]{}<>|;,=+@#~*?:\n')
    for (const platform of ['win32', 'linux', 'darwin'] as const)
      assert.equal(printedPath(`/work/Shop${sign} 2026`, platform), null, `${platform} ${sign}`);
  assert.equal(printedPath('/work\\shop', 'linux'), null);
  assert.equal(printedPath('C:/work', 'linux'), null);
});

test('a branch sitting at main behind a pull request commit made in the browser asks to git pull', async (t) => {
  const { world, row, hostFor, target } = await setup(t);
  git(world.work, ['reset', '--hard', row.base]);
  const atMain = { ...target, head: row.base };
  const refusal = async (head: string) => {
    let caught: { code?: string; message?: string } = {};
    await deliverProject(hostFor([{ ...row, head }]), atMain).catch((error: unknown) => {
      caught = error as { code?: string; message?: string };
    });
    return caught;
  };
  const fetched = git(world.work, [
    'commit-tree',
    `${row.head}^{tree}`,
    '-p',
    row.base,
    '-m',
    'Edited in browser',
  ]).trim();
  for (const browserHead of ['d'.repeat(40), fetched]) {
    const { code, message } = await refusal(browserHead);
    assert.equal(code, 'pull_refused');
    assert.equal(
      message,
      'GitHub shows another commit for this pull request than this checkout has. This branch does not have it, so it came from somewhere else, for example "Update branch", an edit in the browser or a bot. Run "git pull" and start again.',
    );
  }
  // When the pull request head also equals main, the generic refusal still applies.
  const same = await refusal(row.base);
  assert.equal(same.code, 'pull_refused');
  assert.equal(
    same.message,
    'Push this branch and make exactly one same-repository pull request to main ready.',
  );
});
