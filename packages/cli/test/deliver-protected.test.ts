// A default branch whose rules keep the landing for GitHub: the tests run, the gate decides, nothing is
// sent, and the answer says what is left to do. The expected command and record are written by hand.
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject } from '../src/deliver.ts';
import { observe } from '../src/observe.ts';
import { EXIT } from '../src/outcome.ts';
import { printedPath } from '../src/printed-path.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { typedIn } from './support/typed-in.ts';
import { branchRules, classicRule } from '../../vcs-github/test/support/world.ts';

type World = Awaited<ReturnType<typeof setup>>;
const deliver = ({ target, row, hostFor }: World) => deliverProject(hostFor([row]), target);
/** The words that Temrax gets when the shell of this system reads the printed command. */
const typed = (command: string): string[] => {
  const echo = `"${process.execPath}" -p "JSON.stringify(process.argv.slice(1))"`;
  return JSON.parse(
    execSync(
      command.replace(/^temrax/u, () => echo),
      { encoding: 'utf8' },
    ),
  );
};
/** A branch that takes a change only through a pull request, merged in one of these ways. */
const pullRule = (...methods: string[]) => ({
  ...branchRules(['PULL_REQUEST']),
  rules: {
    totalCount: 1,
    nodes: [{ type: 'PULL_REQUEST', parameters: { allowedMergeMethods: methods } }],
  },
});
/** The decision that the ref of the records holds last. */
const decided = ({ world }: World) => {
  const names = git(world.work, ['ls-tree', '-r', '--name-only', 'refs/temrax/decisions']);
  const records = names.split('\n').filter(Boolean);
  return records.map((name) =>
    JSON.parse(git(world.work, ['show', `refs/temrax/decisions:${name}`])),
  );
};

test('a protected default branch is tested and judged, and the answer hands the landing over', async (t) => {
  const at = await setup(t, 'counted', 'develop');
  const { world, service, row, remote } = at;
  accountHome(t, world.host.home);
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  remote.rules = pullRule('SQUASH', 'REBASE');
  let background: readonly string[] = [];
  const host = {
    ...at.hostFor([row]),
    background: (argv: readonly string[]) => void (background = argv),
  };
  assert.equal(await deliverProject(host, at.target), EXIT.passed, JSON.stringify(world.last()));
  const line = world.last();
  // Whoever reads no further than this knows that nothing has landed.
  assert.deepEqual(Object.keys(line).slice(0, 3), ['command', 'exit', 'hint']);
  assert.equal(
    line.hint,
    [
      'Nothing has landed yet.',
      'The rules of develop let only GitHub land a change, so Temrax has tested and judged it and changed nothing.',
      `First check that develop still points to ${row.base}. If it moved, run temrax deliver again instead.`,
      'Run the command "merge" under "next" once. It checks the pull request head only.',
      'GitHub may create a different commit.',
      'Then read whether the pull request is merged, and say so.',
      'When GitHub refuses, for example while a check or an approval is missing, name the reason and stop:',
      'never repeat the command, add an option or go around a rule.',
      'After the merge run "collect" once. A failure of that changes nothing.',
      `The result holds for ${row.head} on ${row.base} alone:`,
      'when the branch or develop has moved, or what was missing is there, run temrax deliver again.',
    ].join(' '),
  );
  assert.deepEqual(line.next, {
    merge: `gh pr merge 7 --repo ${NAME} --squash --match-head-commit ${row.head}`,
    collect: `temrax observe --fetch --main refs/remotes/origin/develop --github-repository ${NAME} --github-pull-request 7`,
  });
  // Afterwards the same is collected as in the background, which knows the programs and the folder.
  const known = ['--repository', '--git', '--gh'];
  const collected = background.filter(
    (word, index) => !known.includes(word) && !known.includes(background[index - 1]!),
  );
  assert.equal(line.next.collect, `temrax ${collected.join(' ')}`);
  assert.equal(line.outcome, 'verified');
  assert.deepEqual(line.merge, { outcome: 'verified', state: 'ready' });
  assert.equal(line.report.status, 'reported');
  assert.deepEqual(service.advances(), []);
  assert.deepEqual(service.enqueues(), []);

  // Called on its own the gate need not run in the project. The command that it prints finds it from there.
  const elsewhere = join(world.world.root, 'elsewhere');
  mkdirSync(elsewhere);
  typedIn(t, elsewhere);
  const { gh, repo } = at.target;
  const named = ['--repository', world.work, '--repository-name', NAME, '--pull-request', '7'];
  const programs = ['--vcs', 'github', '--gh', gh, '--git', repo.git];
  assert.equal(
    await run(['gate', ...named, ...programs, '--green', line.green], host),
    EXIT.passed,
  );
  const alone = world.last();
  assert.equal(alone.outcome, 'verified');
  assert.equal(alone.next.merge, line.next.merge);
  assert.equal(alone.hint, line.hint);
  // Nothing here asks the network: the fetch ends at once.
  git(world.work, ['remote', 'set-url', 'origin', join(elsewhere, 'none')]);
  git(world.work, ['update-ref', 'refs/remotes/origin/develop', row.base]);
  assert.equal(await run(typed(alone.next.collect), host), EXIT.passed);
  assert.equal(world.last().command, 'observe');
  // Shells read this folder in different ways, so the sentence names it, and the command is for there.
  const odd = join(world.world.root, 'Shop! 2026');
  git(world.work, ['worktree', 'add', '--quiet', '--detach', odd, row.head]);
  const there = ['--repository', odd, ...named.slice(2)];
  assert.equal(
    await run(['gate', ...there, ...programs, '--green', line.green], host),
    EXIT.passed,
  );
  const told = world.last();
  assert.equal(told.next.collect, line.next.collect);
  assert.equal(told.hint, `${line.hint} Run "collect" in the project folder: ${odd}`);
  // The one that `deliver` prints is for the project as well, where it was typed.
  await assert.rejects(observe(typed(line.next.collect).slice(1), host), {
    code: 'missing_option',
  });

  // The stored decision is the one of a landing.
  const [record, ...more] = decided(at);
  assert.deepEqual(more, []);
  assert.equal(record.decision, 'merge');
  assert.deepEqual(
    [record.subject.base, record.subject.head, record.subject.tree],
    [row.base, row.head, git(world.work, ['rev-parse', `${row.head}^{tree}`]).trim()],
  );

  // Again the tests are not run. When the rule is gone, the same change lands.
  assert.equal(starts(), 'S');
  assert.equal(await deliver(at), EXIT.passed);
  const again = world.last();
  assert.deepEqual([again.hint, again.next, again.green], [line.hint, line.next, line.green]);
  assert.equal(again.decision.digest, line.decision.digest);
  remote.rules = branchRules(['DELETION', 'NON_FAST_FORWARD', 'CREATION']);
  assert.equal(await deliver(at), EXIT.passed);
  assert.equal(starts(), 'S');
  assert.equal(world.last().outcome, 'merged');
  assert.equal(world.last().hint, undefined);
  assert.equal(service.advances().length, 1);
});

// `packages/vcs-github/test/protected-main-gegenprobe.test.ts` holds the whole table of the ways to merge.
test('the command takes the first way to merge that is allowed, and there may be none', async (t) => {
  const at = await setup(t);
  const settings = (squash: boolean, merge: boolean, rebase: boolean) => ({
    squashMergeAllowed: squash,
    mergeCommitAllowed: merge,
    rebaseMergeAllowed: rebase,
  });
  for (const [rules, merges, method] of [
    [pullRule('MERGE', 'REBASE'), settings(true, true, true), 'merge'],
    [pullRule('SQUASH'), settings(false, true, false), null],
  ] as const) {
    Object.assign(at.remote, { rules, merges });
    assert.equal(await deliver(at), EXIT.passed);
    const { hint, next } = at.world.last();
    const [, given = null] = / --(\w+) --match-head-commit /u.exec(String(next.merge)) ?? [];
    assert.equal(given, method, JSON.stringify([rules, merges]));
    assert.equal(next.merge === null, method === null);
    assert.equal(/They leave no way to merge that Temrax can name/u.test(hint), method === null);
    assert.doesNotMatch(JSON.stringify(at.world.last()), /--admin|--auto/u);
  }
  assert.deepEqual(at.service.advances(), []);
});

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
  assert.equal(await deliver(at), EXIT.passed);
  assert.equal(at.world.last().outcome, 'verified');
  at.remote.rules = { ...branchRules(), rules: { totalCount: 1 } };
  assert.equal(await deliver(at), EXIT.jobBlocked);
  assert.equal(at.world.last().merge.refused, 'invalid_record');
  assert.deepEqual([...red.service.advances(), ...at.service.advances()], []);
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
