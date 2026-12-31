import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { checkoutPull, project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath } from './support/world.ts';

test('a conflict names at most five files and leaves the work and the decision alone', async (t) => {
  const { world, service, row, hostFor } = await setup(t, 'pass', 'develop');
  const { work, base, head } = world;
  const files = (text: string) =>
    Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => [name + '.txt', text]));
  row.head = world.commitOn(head, files('ours\n'), 'Local additions');
  row.base = world.commitOn(base, files('theirs\n'), 'Other additions');
  git(work, ['switch', row.branch]);
  git(work, ['merge', '--ff-only', row.head]);
  const host = hostFor([row]);
  for (const dirty of [false, true]) {
    if (dirty) writeFileSync(join(work, 'notes.txt'), 'not committed\n');
    const before = git(work, ['status', '--porcelain']);
    assert.equal(
      await deliverProject(host, await project(host, work, gitPath())),
      EXIT.domainBlocked,
    );
    const answer = world.last();
    assert.equal(git(work, ['status', '--porcelain']), before);
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    if (dirty) {
      assert.equal(answer.outcome, 'blocked');
      assert.equal(answer.reason, 'dirty_tree');
      assert.match(answer.hint, /commit what belongs to your change/iu);
      assert.doesNotMatch(answer.hint, /git merge/iu);
      continue;
    }
    assert.equal(answer.outcome, 'merge_refused');
    assert.equal(answer.merge.refused, 'merge_conflict');
    assert.equal(answer.judgements, 0);
    assert.equal(answer.decision, null);
    assert.match(answer.message, /a\.txt.*b\.txt.*c\.txt.*d\.txt.*e\.txt.*and 2 more/u);
    assert.doesNotMatch(answer.message, /[fg]\.txt/u);
    assert.match(
      answer.message,
      /git fetch origin.*git merge origin\/develop.*resolve.*git add.*git commit.*git push.*temrax deliver/iu,
    );
    assert.doesNotMatch(answer.message, /commit your .*changes first/iu);
  }
  assert.deepEqual(service.advances(), []);
});

test('ask for the first change before a pull request even when the base moved', async (t) => {
  const { world, row, hostFor, remote, service } = await setup(t, 'pass');
  const { work, base } = world;
  const later = world.commitOn(base, { 'more.txt': 'new\n' }, 'Advance main');
  git(work, ['switch', row.branch]);
  git(work, ['branch', '-m', 'original']);
  git(work, ['switch', '-c', row.branch, base]);
  const target = await project(world.host, work, gitPath());
  for (const tip of [base, later]) {
    remote.tip = tip;
    await assert.rejects(checkoutPull(hostFor([]), target, 'deliver'), (error: Error) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'pull_refused');
      assert.match(error.message, /Nothing to deliver yet.*commit.*temrax deliver/iu);
      assert.doesNotMatch(error.message, /pull request/iu);
      return true;
    });
  }
  git(work, ['merge', '--ff-only', 'original']);
  const changed = await project(world.host, work, gitPath());
  await assert.rejects(checkoutPull(hostFor([]), changed, 'deliver'), {
    code: 'pull_refused',
    message: /open one pull request/u,
  });
  assert.deepEqual(service.advances(), []);
});

test('a branch without a first commit gets a first-commit step', async (t) => {
  const { world } = await setup(t, 'pass');
  git(world.work, ['switch', '--orphan', 'blank']);
  await assert.rejects(project(world.host, world.work, gitPath()), {
    code: 'checkout_refused',
    message: /first commit/iu,
  });
});

test('an unpublished branch on another Git host needs its own commit before a push', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);
  const later = world.commitOn(world.head, { 'more.txt': 'new\n' }, 'Advance main');
  git(world.work, ['switch', branch]);
  for (const targetTip of [world.head, later, world.base]) {
    const remote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip,
      branchName: branch,
      branchTip: null,
    });
    const { exit, answer } = await invoke({ ...world.host, gitPush: () => remote.runner });
    assert.equal(exit, EXIT.refused);
    assert.equal(answer.refusal, 'branch_unpushed');
    assert.equal(remote.pushInvocations.length, 0);
    assert.ok(answer.message.includes(`git push -u origin ${branch}`));
    if (targetTip === world.base) {
      assert.match(answer.message, /^Push your branch first/u);
    } else {
      assert.match(
        answer.message,
        /^Nothing to deliver yet\. Commit your changes.*push.*temrax deliver/u,
      );
    }
  }
});

test('uncommitted work stops merge and push advice when another host moved main', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);
  const newer = world.commitOn(world.base, { 'more.txt': 'new\n' }, 'Advance main');
  git(world.work, ['switch', branch]);
  const missing = 'c'.repeat(40);
  const check = async (targetTip: string) => {
    const remote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip,
      branchName: branch,
      branchTip: world.head,
    });
    const result = await invoke({
      ...world.host,
      gitPush: () => remote.runner,
      execution: () => assert.fail('unexpected test run'),
    });
    assert.equal(remote.pushInvocations.length, 0);
    return result;
  };
  writeFileSync(join(world.work, 'notes.txt'), 'work in progress\n');
  for (const tip of [missing, newer]) {
    await t.test(tip === missing ? 'unfetched' : 'diverged', async () => {
      const { exit, answer } = await check(tip);
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
      assert.equal(answer.reason, 'dirty_tree');
      assert.doesNotMatch(answer.hint, /git merge|push your branch/iu);
    });
  }
  writeFileSync(join(world.work, '.git', 'shallow'), world.base + '\n');
  const shallow = await check(missing);
  assert.equal(shallow.exit, EXIT.refused);
  assert.equal(shallow.answer.refusal, 'base_changed');
  assert.match(shallow.answer.message, /git fetch --unshallow/u);
});
