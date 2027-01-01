import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { settings } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { landWithGit, realDelivery } from './support/protected-rows.ts';
import { git, NAME } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
    // Keep a complete landing and the moved-base handover. The other histories use real
    // Git for commit counts and merge parents without repeating project verification.
    const result =
      more === 'none' || more === 'moved base'
        ? await realDelivery({ ...at, target: { ...at.target, head: row.head } })
        : await landWithGit(at);
    assert.equal(result.exit, EXIT.passed);
    const { outcome, hint, next } = result;
    assert.equal(service.advances().length, outcome === 'merged' ? 1 : 0);
    const command = `gh pr merge 7 --repo ${NAME} --WAY --match-head-commit ${row.head}`;
    const way = / --(squash|merge|rebase) /u.exec(next?.merge ?? '')?.[1];
    if (outcome === 'verified') assert.equal(next?.merge, command.replace('WAY', way!));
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
    message: `GitHub shows no repository ${NAME} to the account that GitHub CLI uses. "gh auth status" names the account, and "gh auth switch" takes another one for all your projects.`,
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
