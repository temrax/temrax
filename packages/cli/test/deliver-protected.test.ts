// A default branch whose rules keep the landing for GitHub: the tests run, the gate decides, nothing is
// sent, and the answer says what is left to do. The expected command and record are written by hand.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject } from './support/deliver-command.ts';
import { observe } from '../src/observe.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import {
  decided,
  deliver,
  mergePolicy,
  pullRule,
  settings,
  typed,
} from './support/deliver-protected.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { commit, countedStock, deliveries, measured, stock } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { typedIn } from './support/typed-in.ts';
import { branchRules } from '../../vcs-github/test/support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
      'Temrax leaves a landing under the rules of develop to GitHub: it has tested and judged the change and changed nothing.',
      'They ask at least for: a pull request.',
      `First check that develop still points to ${row.base}. If it moved, run temrax deliver again instead.`,
      'Run the command "merge" under "next" once. It checks the pull request head only.',
      'GitHub may create a different commit.',
      'Then read whether the pull request is merged, and say so.',
      'When GitHub refuses, the command often does not say why:',
      `name what is still missing of what the rules ask, as the page of the pull request shows it (gh pr view 7 --repo ${NAME} --web), and stop.`,
      'Never repeat the command, add an option or go around a rule.',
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
  // Naming a repository does not make a local path a GitHub origin.
  git(world.work, ['remote', 'set-url', 'origin', join(elsewhere, 'none')]);
  git(world.work, ['update-ref', 'refs/remotes/origin/develop', row.base]);
  assert.equal(await run(typed(alone.next.collect), host), EXIT.refused);
  assert.equal(world.last().refusal, 'github_host_mismatch');
  // Without an origin URL the explicit adapter can collect offline from the recorded ref.
  git(world.work, ['config', '--unset', 'remote.origin.url']);
  assert.equal(await run(typed(alone.next.collect), host), EXIT.passed);
  assert.equal(world.last().command, 'observe');
  git(world.work, ['config', 'remote.origin.url', 'https://github.com/' + NAME + '.git']);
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

// The rules are changed while a delivery runs, in the moment before GitHub answers the last look at them.
test('the rules that count are those of the last look before the landing', async (t) => {
  const at = await setup(t);
  const [open, closed] = [branchRules(), pullRule('SQUASH')];
  const change = async (from: object, to: object) => {
    at.remote.rules = from;
    at.onLanding(() => void (at.remote.rules = to));
    assert.equal(await deliver(at), EXIT.passed, JSON.stringify(at.world.last()));
    return [at.world.last().outcome, at.service.advances().length];
  };
  assert.deepEqual(await change(open, closed), ['verified', 0]);
  assert.deepEqual(await change(closed, open), ['merged', 1]);
});

test('the gate on its own tests, judges once and hands over without an earlier run', async (t) => {
  const at = await setup(t, 'pass', 'develop');
  const { world, service, row, remote, target } = at;
  remote.rules = pullRule('SQUASH');
  const elsewhere = join(world.world.root, 'elsewhere');
  mkdirSync(elsewhere);
  typedIn(t, elsewhere);
  const named = ['--repository', world.work, '--repository-name', NAME, '--pull-request', '7'];
  const programs = ['--vcs', 'github', '--gh', target.gh, '--git', target.repo.git];
  const exit = await run(['gate', ...named, ...programs], at.hostFor([row]));
  const line = world.last();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.deepEqual([line.command, line.outcome, line.judgements], ['gate', 'verified', 1]);
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  assert.equal(
    line.next.merge,
    `gh pr merge 7 --repo ${NAME} --squash --match-head-commit ${row.head}`,
  );
  assert.deepEqual([service.advances(), service.enqueues()], [[], []]);
  const records = decided(at);
  assert.equal(records.length, 1);
  const { decision, subject } = records[0];
  const tree = git(world.work, ['rev-parse', `${row.head}^{tree}`]).trim();
  assert.deepEqual(
    [decision, subject.base, subject.head, subject.tree],
    ['merge', row.base, row.head, tree],
  );
});

// `packages/vcs-github/test/protected-main-gegenprobe.test.ts` holds the whole table of the ways to merge.
test('the command takes the first way to merge that is allowed, and there may be none', async (t) => {
  const at = await setup(t);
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

test('only the target decides who merges a writable branch', async (t) => {
  for (const owner of [true, false]) {
    const at = await setup(t, 'pass', false, {
      configText: mergePolicy(owner ? 'owner' : 'default'),
      files: VERIFIED_PROJECT,
    });
    const { work } = at.world;
    writeFileSync(join(work, 'temrax.config.json'), mergePolicy(owner ? 'default' : 'owner'));
    const head = commit(work, stock, measured(countedStock));
    const { deliver } = deliveries(at);
    const { exit, answer } = await deliver();
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    assert.equal(answer.outcome, owner ? 'verified' : 'merged');
    assert.equal(at.service.advances().length, owner ? 0 : 1);
    assert.deepEqual(at.service.enqueues(), []);
    if (!owner) continue;
    assert.equal(answer.proof.state, 'proven');
    assert.match(answer.message, /1 of 1 criterion, checked by a test/u);
    assert.equal(answer.target, 'main');
    assert.equal(answer.head, head);
    assert.equal(answer.base, at.row.base);
    assert.ok(answer.hint.includes('https://github.com/' + NAME + '/pull/7'));
    assert.match(answer.hint, /operation\.merge/u);
    assert.equal(answer.next.merge, null);
    assert.equal(answer.next.collect, null);
    const { gh, repo } = at.target;
    const alone = [
      'gate',
      '--vcs',
      'github',
      '--gh',
      gh,
      '--git',
      repo.git,
      '--repository',
      work,
      '--repository-name',
      NAME,
      '--pull-request',
      '7',
      '--green',
      answer.green,
    ];
    assert.equal(await run(alone, at.hostFor([at.row])), EXIT.passed);
    assert.equal(at.world.last().next.merge, null);
    assert.deepEqual(at.service.advances(), []);
    assert.deepEqual(at.service.enqueues(), []);
  }
});

test('owner handover still requires passing tests and the required review', async (t) => {
  for (const review of [false, true]) {
    const at = await setup(t, 'pass', false, {
      configText: mergePolicy('owner', review),
      files: VERIFIED_PROJECT,
    });
    commit(at.world.work, stock, measured(countedStock + (review ? '' : ' throw Error("red");')));
    const { exit, answer } = await deliveries(at).deliver();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(answer.outcome, 'blocked');
    assert.deepEqual(at.service.advances(), []);
    assert.deepEqual(at.service.enqueues(), []);
  }
});
