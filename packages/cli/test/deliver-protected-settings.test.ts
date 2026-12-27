// Merge settings, clone/token refusals, failing changes, printed paths, and browser commits.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { printedPath } from '../src/printed-path.ts';
import { accountHome } from './support/account-home.ts';
import { decided, deliver, pullRule, settings, typed } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { branchRules, classicRule } from '../../vcs-github/test/support/world.ts';

test('Temrax lands only commits that the repository takes as they are', async (t) => {
  /** Delivers the change of the test with these commits more on its branch. */
  const landing = async (
    merges: object,
    more: 'none' | 'empty commit' | 'merge' | 'moved base',
  ) => {
    const at = await setup(t);
    const { world, row, remote, service } = at;
    accountHome(t, world.host.home);
    const local = (...args: string[]) => git(world.work, args).trim();
    if (more === 'empty commit') local('commit', '--quiet', '--allow-empty', '-m', 'Nothing');
    if (more === 'merge') {
      const side = local('commit-tree', `${row.base}^{tree}`, '-p', row.base, '-m', 'Side');
      local('merge', '--quiet', '--no-edit', side);
    }
    if (more === 'moved base')
      row.base = remote.tip = local(
        'commit-tree',
        `${row.base}^{tree}`,
        '-p',
        row.base,
        '-m',
        'Elsewhere',
      );
    row.head = local('rev-parse', 'HEAD');
    remote.merges = merges;
    const target = { ...at.target, head: row.head };
    assert.equal(await deliverProject(at.hostFor([row]), target), EXIT.passed);
    const { outcome, hint, next } = world.last();
    assert.equal(service.advances().length, outcome === 'merged' ? 1 : 0);
    const command = `gh pr merge 7 --repo ${NAME} --WAY --match-head-commit ${row.head}`;
    const way = / --(squash|merge|rebase) /u.exec(next?.merge ?? '')?.[1];
    if (next) assert.equal(next.merge, command.replace('WAY', way!));
    return { outcome, way, hint };
  };
  const squashOnly = settings(true, false, false);
  const rebaseOnly = settings(false, false, true);
  for (const [merges, more, outcome, way, why] of [
    [squashOnly, 'none', 'merged', undefined, null],
    [squashOnly, 'empty commit', 'verified', 'squash', /, and this branch has 2 commits\./u],
    [rebaseOnly, 'empty commit', 'merged', undefined, null],
    [rebaseOnly, 'merge', 'verified', 'rebase', /, and a merge commit would have to land\./u],
    [rebaseOnly, 'moved base', 'verified', 'rebase', /, and a merge commit would have to land\./u],
  ] as const) {
    const found = await landing(merges, more);
    const name = JSON.stringify([merges, more]);
    assert.deepEqual([found.outcome, found.way], [outcome, way], name);
    if (why === null) continue;
    assert.match(
      found.hint,
      /^Nothing has landed yet\. This repository does not take the commits of a branch as they are/u,
      name,
    );
    assert.match(found.hint, why, name);
    assert.doesNotMatch(found.hint, /the rules of|They ask/u, name);
  }
});

test('a clone that GitHub knows better is told what to do, before any test', async (t) => {
  const at = await setup(t, 'counted');
  const { world, row, remote, target } = at;
  const refusal = async (rows: object[] = [row], environment: Record<string, string> = {}) => {
    const host = at.hostFor(rows);
    let refused: { code?: string; message?: string } = {};
    await deliverProject(
      { ...host, environment: { ...host.environment, ...environment } },
      target,
    ).catch((error: unknown) => void (refused = error as Error));
    return { code: refused.code, message: refused.message };
  };
  // Renamed: GitHub goes on answering for the old name. The command keeps the form of the address.
  remote.name = 'example-org/better-name';
  const origin = git(world.work, ['config', 'remote.origin.url']).trim();
  for (const [address, command] of [
    [`https://github.com/${NAME}`, 'https://github.com/example-org/better-name.git'],
    [`git@github.com:${NAME}.git`, 'git@github.com:example-org/better-name.git'],
    [`ssh://git@github.com/${NAME}.git`, 'ssh://git@github.com/example-org/better-name.git'],
  ] as const) {
    git(world.work, ['config', 'remote.origin.url', address]);
    assert.deepEqual(await refusal(), {
      code: 'checkout_refused',
      message: `This repository is called example-org/better-name on GitHub now, and "origin" still has its old name. Run: git remote set-url origin "${command}" Then start again.`,
    });
  }
  // An address of another form can hold what nobody else should see.
  git(world.work, ['config', 'remote.origin.url', `https://toy-word@github.com/${NAME}.git`]);
  const other = await refusal();
  assert.match(other.message!, /Put the new name into the address: "git remote get-url origin"/u);
  assert.doesNotMatch(other.message!, /toy-word/u);
  git(world.work, ['config', 'remote.origin.url', origin]);
  // Another way to write the same name is no other name.
  remote.name = NAME.toUpperCase();
  assert.notEqual((await refusal([])).code, 'checkout_refused');
  delete remote.name;

  remote.missing = true;
  assert.deepEqual(await refusal(), {
    code: 'github_unavailable',
    message: `GitHub shows no repository ${NAME} to the account that GitHub CLI uses. "gh auth status" names the account, and "gh auth switch" takes another one.`,
  });
  // A token that sees other repositories only, as people have one for private packages.
  assert.deepEqual(await refusal([row], { GITHUB_TOKEN: 'an invented word' }), {
    code: 'github_unavailable',
    message: `GitHub shows no repository ${NAME} to the token in the variable GITHUB_TOKEN of this shell, and GitHub CLI takes it in place of your sign-in. Take the variable out of this shell, or use a token that can read the repository, and start again.`,
  });
  delete remote.missing;

  // A commit that only GitHub has, also when an editor has fetched it by itself. Then one that waits for a
  // push, and a branch that went on at both ends.
  const on = (parent: string) =>
    git(world.work, ['commit-tree', `${parent}^{tree}`, '-p', parent, '-m', 'Elsewhere']).trim();
  for (const [head, said] of [
    ['c'.repeat(40), /This branch does not have it.* Run "git pull" and start again\.$/u],
    [on(row.head), /This branch does not have it.* Run "git pull" and start again\.$/u],
    [row.base, /than this checkout has\. Push your commit\. Right after a push wait/u],
    [on(row.base), /each side has commits that the other one lacks\. Right after a push wait/u],
  ] as const) {
    const { code, message } = await refusal([{ ...row, head }]);
    assert.equal(code, 'pull_refused');
    assert.match(message!, said);
  }
  assert.equal(existsSync(join(world.world.root, 'starts')), false);
});

test('a refused token is named by its variable, because it takes the place of the sign-in', async (t) => {
  const at = await setup(t);
  const host = at.hostFor([at.row]);
  const answer = async (environment: Readonly<Record<string, string | undefined>>) => {
    let message = '';
    const github = () => ({
      run: async () => ({
        exit: 1,
        stdout: Buffer.from('{"message":"Bad credentials","status":"401"}'),
      }),
    });
    const own = { ...host, github, environment: { ...host.environment, ...environment } };
    await deliverProject(own, at.target).catch((error: Error) => void (message = error.message));
    return message;
  };
  const value = 'invented-token-never-real';
  assert.match(await answer({ GITHUB_TOKEN: value }), /variable GITHUB_TOKEN of this shell/u);
  assert.match(await answer({ GITHUB_TOKEN: value, GH_TOKEN: value }), /variable GH_TOKEN of/u);
  for (const environment of [{}, { GH_TOKEN: '' }])
    assert.match(await answer(environment), /Run "gh auth login"\.$/u);
  assert.ok(!(await answer({ GITHUB_TOKEN: value })).includes(value));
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
