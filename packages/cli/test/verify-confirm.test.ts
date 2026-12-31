// `temrax verify confirm` (stage 1b, REQ-VERIFY-024) on an invented project: the architect confirms
// the merge predicted for a pull request's head in a version-2 plan approval that names the
// subject; a conflict, a path outside the contract's scope and an invalid head are refused before
// anything is stored, each with its twin. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import type { ContractHead } from '@temrax/schema/verify';
import { addCheckout, removeCheckout } from '@temrax/vcs-github';
import { readApproval } from '@temrax/verify';
import { workingTreeDifference } from '../../verify/src/git.ts';
import { run } from '../src/cli.ts';
import { DEAD_AFTER_MS, forgetMaker, newCheckout } from '../src/gate-checkouts.ts';
import { placesOf } from '../src/places.ts';
import { EXIT } from '../src/outcome.ts';
import { confirm } from '../src/verify-confirm.ts';
import { answeredCall } from '../../verify/test/support/broken-input.ts';
import { linksToFiles } from '../../verify/test/support/links.ts';
import { adapter } from './support/queue-world.ts';
import { APPROVE, CONTRACT, verifyWorld, type VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const git = (world: VerifyWorld, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8' }).trim();
const headOf = (world: VerifyWorld) => git(world, 'rev-parse', 'HEAD');
const store = (world: VerifyWorld) => ({
  repository: world.repository,
  git: gitPath(),
  ref: 'refs/temrax/approvals',
});
const confirmLine = (world: VerifyWorld, head: string, extra: readonly string[] = []) => [
  'verify',
  'confirm',
  ...world.shared(),
  '--head',
  head,
  ...APPROVE,
  ...extra,
];

function teamWorld(t: Parameters<typeof verifyWorld>[0]) {
  const world = verifyWorld(t, { schemaVersion: 5, ...teamProject });
  git(world, 'config', '--local', 'temrax.account', 'toy-owner');
  return world;
}

test('single-user mode refuses confirmation before storing any record', async (t) => {
  const world = verifyWorld(t);
  const head = headOf(world);
  assert.equal(await run(confirmLine(world, head), world.host), EXIT.refused);
  assert.equal(
    await run(
      [
        'verify',
        'confirmation',
        '--repository',
        world.repository,
        '--base',
        world.base,
        '--head',
        head,
        '--contract',
        world.contract,
        '--git',
        gitPath(),
      ],
      world.host,
    ),
    EXIT.refused,
  );
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
});

test('confirm: the architect confirms the predicted merge; the approval names its subject, and the worktree is gone', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  assert.equal(await run(confirmLine(world, head), world.host), EXIT.passed);
  const line = world.line();
  assert.equal(line.outcome, 'confirmed', JSON.stringify(line));
  const tree = git(world, 'merge-tree', '--write-tree', world.base, head).split('\n')[0];
  assert.deepEqual(line.subject, { base: world.base, head, tree });
  const approval = await readApproval(store(world), line.approval);
  assert.ok(approval !== null);
  assert.equal(approval.schemaVersion, 3);
  assert.deepEqual(approval.schemaVersion === 3 ? approval.subject : null, line.subject);
  assert.deepEqual(approval.approver, {
    role: 'architect',
    profile: 'example-architect',
    account: 'toy-owner',
  });
  assert.equal(approval.binding.base, world.base);
  assert.equal(approval.binding.tree, tree);
  // The binding names the predicted merge commit: the base and the head are its parents.
  assert.deepEqual(
    git(world, 'rev-list', '--parents', '-n', '1', approval.binding.head).split(' '),
    [approval.binding.head, world.base, head],
  );
  // Only the repository's own worktree is left.
  const worktrees = git(world, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((entry) => entry.startsWith('worktree '));
  assert.equal(worktrees.length, 1);
});

test('confirm: an invalid head is refused before anything is stored; its twin above confirms', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  const without = confirmLine(world, head);
  without.splice(without.indexOf('--head'), 2);
  assert.equal(await run(without, world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'missing_option');
  for (const value of [head.slice(0, 12), head.toUpperCase(), 'HEAD']) {
    assert.equal(await run(confirmLine(world, value), world.host), EXIT.refused, value);
    assert.equal(world.line().refusal, 'invalid_option', value);
  }
  // A full object ID that names no commit of the repository.
  assert.equal(await run(confirmLine(world, 'e'.repeat(40)), world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'verify_refused');
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
});

test('confirm: a head that does not merge cleanly into the base is refused', async (t) => {
  const world = teamWorld(t);
  // Two branches off the base change the same line in two ways.
  const branch = (name: string, value: string) => {
    git(world, 'checkout', '--quiet', '-b', name, world.base);
    writeFileSync(join(world.repository, 'example.ts'), `export const example = ${value};\n`);
    git(
      world,
      '-c',
      'user.name=Example Author',
      '-c',
      'user.email=author@example.invalid',
      'commit',
      '--quiet',
      '-am',
      name,
    );
    return headOf(world);
  };
  const one = branch('one', '3');
  const two = branch('two', '4');
  const line = confirmLine(world, two);
  line[line.indexOf('--base') + 1] = one;
  assert.equal(await run(line, world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'merge_conflict');
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
});

test("confirm: a changed path outside the contract's scope is refused; the whole repository's scope confirms", async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  const narrow = join(world.root, 'narrow-contract.json');
  writeFileSync(narrow, JSON.stringify({ ...CONTRACT, scope: ['docs/'] }));
  const line = confirmLine(world, head);
  line[line.indexOf('--contract') + 1] = narrow;
  assert.equal(await run(line, world.host), EXIT.refused);
  const refusal = world.line();
  assert.equal(refusal.refusal, 'contract_scope');
  assert.match(refusal.message, /example\.ts/u);
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
  // The twin with the contract's scope `repository` is the first test above.
});

test('confirmation: the stored confirmation is found for its subject and contract; another head or contract is unconfirmed', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  const status = (headValue: string, contract = world.contract) => [
    'verify',
    'confirmation',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--head',
    headValue,
    '--contract',
    contract,
    '--git',
    gitPath(),
  ];
  // Before the confirmation nothing is stored.
  assert.equal(await run(status(head), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
  assert.equal(await run(confirmLine(world, head), world.host), EXIT.passed);
  const digest = world.line().approval;
  assert.equal(await run(status(head), world.host), EXIT.passed);
  const found = world.line();
  assert.equal(found.outcome, 'confirmed');
  assert.deepEqual(found.approvals, [digest]);
  // Claim 2, team part: a head pushed after the confirmation is not confirmed.
  writeFileSync(join(world.repository, 'example.ts'), 'export const example = 5;\n');
  git(
    world,
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-am',
    'a later head',
  );
  assert.equal(await run(status(headOf(world)), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
  // Another contract than the confirmed one is not confirmed either.
  const other = join(world.root, 'other-contract.json');
  writeFileSync(other, JSON.stringify({ ...CONTRACT, package: 'EXAMPLE.2' }));
  assert.equal(await run(status(head, other), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
});

// ---- Round 1 of the review: replace objects, the repository's configuration and attributes, the
// read-only query, a damaged store and a locked worktree ------------------------------------------

const author = ['-c', 'user.name=Example Author', '-c', 'user.email=author@example.invalid'];

/** A branch off the base that sets the example's value; its head. */
function branchOff(world: VerifyWorld, name: string, value: string): string {
  git(world, 'checkout', '--quiet', '-b', name, world.base);
  writeFileSync(join(world.repository, 'example.ts'), `export const example = ${value};\n`);
  git(world, ...author, 'commit', '--quiet', '-am', name);
  return headOf(world);
}

const request = (world: VerifyWorld, head: string) => ({
  repository: world.repository,
  git: gitPath(),
  base: world.base,
  head,
  contract: CONTRACT as unknown as ContractHead,
});

const worktreeCount = (world: VerifyWorld) =>
  git(world, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((entry) => entry.startsWith('worktree ')).length;

/** A linked worktree on a disconnected drive must keep its own index. */
function disconnectWorktree(world: VerifyWorld) {
  const folder = join(world.home, 'other');
  const away = join(world.home, 'disconnected');
  git(world, 'worktree', 'add', '--quiet', '--detach', folder, world.base);
  writeFileSync(join(folder, 'staged.txt'), 'saved in the index');
  git(world, '-C', folder, 'add', 'staged.txt');
  renameSync(folder, away);
  return (expected = 2) => {
    renameSync(away, folder);
    assert.equal(git(world, '-C', folder, 'status', '--porcelain'), 'A  staged.txt');
    assert.equal(worktreeCount(world), expected);
  };
}

test('recheck cleanup preserves a disconnected worktree when its own folder is gone', async (t) => {
  const world = teamWorld(t);
  const reconnect = disconnectWorktree(world);
  const folder = join(world.home, 'recheck');
  const target = request(world, headOf(world));
  await addCheckout(target, target.head, folder);
  rmSync(folder, { recursive: true });
  await removeCheckout(target, folder);
  reconnect();
});

test('confirm preserves a disconnected worktree after the first removal fails', async (t) => {
  const world = teamWorld(t);
  const reconnect = disconnectWorktree(world);
  let first = true;
  const removal = answeredCall(t, (args) => {
    if (!first || !args.includes('remove')) return false;
    first = false;
    return true;
  });
  removal.answer(1);
  const exit = await confirm(world.host, request(world, headOf(world)), async (_host, checkout) => {
    rmSync(checkout.repository, { recursive: true });
    return EXIT.passed;
  });
  assert.equal(exit, EXIT.passed);
  assert.equal(removal.count(), 1);
  reconnect();
});

test('confirm preserves a disconnected worktree when writing the checkout fails', async (t) => {
  const world = teamWorld(t);
  const reconnect = disconnectWorktree(world);
  const reset = answeredCall(t, (args) => args.includes('reset'));
  reset.answer(1);
  await assert.rejects(
    confirm(world.host, request(world, headOf(world)), async () => assert.fail('checkout failed')),
    { code: 'git_failed', message: 'the worktree of the predicted merge was not made' },
  );
  assert.equal(reset.count(), 1);
  reconnect();
});

for (const kind of ['gate', 'confirm'] as const) {
  test(`${kind} recovers an abandoned checkout and keeps live, locked and unrelated worktrees`, async (t) => {
    const world = teamWorld(t);
    const target = request(world, headOf(world));
    const reconnect = disconnectWorktree(world);
    const state = placesOf(world.home).state;
    const parent =
      kind === 'gate' ? join(state, 'gate', 'checkouts') : join(state, 'verify', 'confirm');
    mkdirSync(parent, { recursive: true });
    const checkout = (name: string) => {
      const folder = join(parent, name);
      git(world, 'worktree', 'add', '--quiet', '--detach', folder, world.base);
      return folder;
    };
    const dead = checkout('merge-dead01');
    const old = new Date(Date.now() - 2 * DEAD_AFTER_MS);
    utimesSync(dead, old, old);
    const live = checkout('merge-live01');
    const locked = checkout('merge-lock01');
    git(world, 'worktree', 'lock', '--reason', 'in use', locked);
    rmSync(locked, { recursive: true });
    const held = checkout('merge-held01');
    git(world, 'worktree', 'lock', held);
    utimesSync(held, old, old);
    const foreign = checkout('personal');
    rmSync(foreign, { recursive: true });
    const nested = checkout('nested/merge-dead02');
    rmSync(nested, { recursive: true });

    if (kind === 'gate') {
      const next = newCheckout(parent, 'recheck');
      await addCheckout(target, world.base, next);
      await removeCheckout(target, next);
      forgetMaker(next);
    } else {
      assert.equal(await confirm(world.host, target, async () => EXIT.passed), EXIT.passed);
    }

    reconnect(7);
    assert.ok(existsSync(join(held, '.git')));
    assert.ok(!existsSync(dead));
    assert.ok(existsSync(join(live, '.git')));
    const listed = git(world, 'worktree', 'list', '--porcelain');
    assert.doesNotMatch(listed, /merge-dead01/u);
    for (const name of ['merge-live01', 'merge-lock01', 'personal', 'merge-dead02'])
      assert.ok(listed.includes(name), name);
  });
}

test('confirm: a replace object does not change what the worktree of the merge holds', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  const blob = git(world, 'rev-parse', `${head}:example.ts`);
  const real = git(world, 'cat-file', 'blob', blob);
  const other = execFileSync(gitPath(), ['-C', world.repository, 'hash-object', '-w', '--stdin'], {
    input: 'export const replaced = 1;\n',
    encoding: 'utf8',
  }).trim();
  git(world, 'replace', blob, other);
  // The twin: without isolation Git reads the replacement.
  assert.equal(git(world, 'cat-file', 'blob', blob), 'export const replaced = 1;');
  let seen = '';
  const exit = await confirm(world.host, request(world, head), async (_host, checkout) => {
    seen = readFileSync(join(checkout.repository, 'example.ts'), 'utf8').trim();
    return EXIT.passed;
  });
  assert.equal(exit, EXIT.passed);
  assert.equal(seen, real);
  assert.equal(worktreeCount(world), 1);
});

test('confirm: a worktree a counted step locked is removed with its registration', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  let folder = '';
  const exit = await confirm(world.host, request(world, head), async (_host, checkout) => {
    folder = checkout.repository;
    execFileSync(gitPath(), ['-C', folder, 'worktree', 'lock', '--reason', 'example', folder]);
    return EXIT.passed;
  });
  assert.equal(exit, EXIT.passed);
  assert.ok(folder !== '' && !existsSync(folder));
  assert.equal(worktreeCount(world), 1);
  // The unlocked twin is the first test of this file.
});

test("confirm and confirmation: the repository's own merge settings never decide the merge", async (t) => {
  const world = teamWorld(t);
  const one = branchOff(world, 'one', '3');
  const two = branchOff(world, 'two', '4');
  const confirmOne = () => {
    const line = confirmLine(world, two);
    line[line.indexOf('--base') + 1] = one;
    return line;
  };
  // Attributes of the repository's own folder: Git itself would merge the conflict as a union.
  const attributes = join(world.repository, '.git', 'info', 'attributes');
  mkdirSync(join(world.repository, '.git', 'info'), { recursive: true });
  writeFileSync(attributes, '* merge=union\n');
  assert.equal(
    spawnSync(gitPath(), ['-C', world.repository, 'merge-tree', '--write-tree', one, two]).status,
    0,
  );
  assert.equal(await run(confirmOne(), world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'merge_conflict');
  rmSync(attributes);
  // A merge setting in the repository's configuration is refused before the merge is formed.
  git(world, 'config', 'merge.default', 'union');
  assert.equal(await run(confirmOne(), world.host), EXIT.refused);
  const refused = world.line();
  assert.equal(refused.refusal, 'unsafe_git_configuration');
  const query = [
    'verify',
    'confirmation',
    '--repository',
    world.repository,
    '--base',
    one,
    '--head',
    two,
    '--contract',
    world.contract,
    '--git',
    gitPath(),
  ];
  assert.equal(await run(query, world.host), EXIT.refused);
  assert.match(world.line().message, /unsafe_git_configuration/u);
  // The twin without the setting: the conflict is a conflict.
  git(world, 'config', '--unset', 'merge.default');
  assert.equal(await run(query, world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'merge_conflict');
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
});

test('confirmation: the query writes no object into the repository, for a clean merge or a conflict', async (t) => {
  const world = teamWorld(t);
  const one = branchOff(world, 'one', '3');
  const two = branchOff(world, 'two', '4');
  const clean = headOf(world);
  const objects = () => git(world, 'count-objects', '-v');
  const query = (base: string, head: string) => [
    'verify',
    'confirmation',
    '--repository',
    world.repository,
    '--base',
    base,
    '--head',
    head,
    '--contract',
    world.contract,
    '--git',
    gitPath(),
  ];
  const before = objects();
  assert.equal(await run(query(world.base, clean), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
  assert.equal(await run(query(one, two), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'merge_conflict');
  assert.equal(objects(), before);
  // The twin: Git's own merge in the repository writes objects, and the count sees them.
  spawnSync(gitPath(), ['-C', world.repository, 'merge-tree', '--write-tree', one, two]);
  assert.notEqual(objects(), before);
});

test('confirmation: a store with a record the reader refuses is refused, never read past', async (t) => {
  const world = teamWorld(t);
  const head = headOf(world);
  assert.equal(await run(confirmLine(world, head), world.host), EXIT.passed);
  const query = [
    'verify',
    'confirmation',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--head',
    head,
    '--contract',
    world.contract,
    '--git',
    gitPath(),
  ];
  // The twin: the store as `confirm` wrote it answers confirmed.
  assert.equal(await run(query, world.host), EXIT.passed);
  const ref = 'refs/temrax/approvals';
  const tip = git(world, 'rev-parse', ref);
  for (const text of [
    '{"kind":"plan-approval","schemaVersion":1}',
    '{"kind":"plan-approval","schemaVersion":3}',
    '{"kind":"marker","schemaVersion":1}',
    '{',
    'null',
  ]) {
    const name = createHash('sha256').update(text).digest('hex');
    const blob = execFileSync(
      gitPath(),
      ['-C', world.repository, 'hash-object', '-w', '--no-filters', '--stdin'],
      { input: text, encoding: 'utf8' },
    ).trim();
    const tree = execFileSync(gitPath(), ['-C', world.repository, 'mktree'], {
      input: `${git(world, 'ls-tree', tip)}\n100644 blob ${blob}\t${name}\n`,
      encoding: 'utf8',
    }).trim();
    git(world, 'update-ref', ref, git(world, ...author, 'commit-tree', tree, '-p', tip, '-m', 'x'));
    assert.equal(await run(query, world.host), EXIT.refused, text);
    const line = world.line();
    assert.equal(line.refusal, 'verify_refused', text);
    assert.match(line.message, /forged_record|approval_store_broken/u, text);
    git(world, 'update-ref', ref, tip);
  }
  assert.equal(await run(query, world.host), EXIT.passed);
});

test('the checkouts of confirm and of the gate hold the links and long paths that their own check expects', async (t) => {
  const world = teamWorld(t);
  const repository = { repository: world.repository, git: gitPath() };
  const feed = (text: string) =>
    execFileSync(gitPath(), ['-C', world.repository, 'hash-object', '-w', '--stdin'], {
      input: text,
      encoding: 'utf8',
    }).trim();
  mkdirSync(join(world.repository, 'pkg', 'brew'), { recursive: true });
  writeFileSync(join(world.repository, 'pkg', 'brew', 'formula.rb'), 'ok\n');
  git(world, 'add', 'pkg/brew/formula.rb');
  // Added to the index alone, so that the repository itself needs neither links nor long paths.
  const folder = `${'segment_with_forty_characters_1234567890/'.repeat(6)}`;
  const long = `${folder}long-path-file.txt`;
  const longLink = `${folder}link`;
  assert.ok(long.length > 260);
  for (const [mode, text, path] of [
    ['120000', 'pkg/brew', 'HomebrewFormula'],
    ['100644', 'content\n', long],
    ['120000', 'long-path-file.txt', longLink],
  ] as const)
    git(world, 'update-index', '--add', '--cacheinfo', `${mode},${feed(text)},${path}`);
  git(world, ...author, 'commit', '--quiet', '-m', 'add tracked links');
  const head = headOf(world);
  try {
    git(world, 'config', '--local', '--unset-all', 'core.symlinks');
  } catch {
    // Already unset locally.
  }

  const saved = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const user = join(world.root, 'user.gitconfig');
  const exception = join(world.root, 'exception.gitconfig');
  const empty = join(world.root, 'empty.gitconfig');
  writeFileSync(empty, '');
  delete process.env.GIT_CONFIG_NOSYSTEM;

  let canMakeSymlink = process.platform !== 'win32';
  if (!canMakeSymlink) {
    const probe = join(world.root, 'sym-probe');
    try {
      symlinkSync(join(world.repository, 'pkg', 'brew'), probe, 'dir');
      canMakeSymlink = true;
      rmSync(probe);
    } catch {
      assert.ok(!process.env.CI, 'the runner of CI can make links');
      canMakeSymlink = false;
      t.diagnostic('without the half with real links: this host refuses to make one');
    }
  }

  const ownConfig = join(world.repository, '.git', 'config');
  const worktrees = () =>
    git(world, 'worktree', 'list', '--porcelain').match(/^worktree /gmu)!.length;
  const gitFolder = realpathSync.native(join(world.repository, '.git')).replaceAll('\\', '/');
  const other = { true: 'false', false: 'true' } as const;
  for (const setting of canMakeSymlink ? (['false', 'true'] as const) : (['false'] as const))
    // The second time the user's configuration says the opposite for the repository's own folder,
    // which does not hold for a checkout elsewhere.
    // The third time it stands in the settings of the system alone.
    for (const [more, isSystem] of [
      ['', false],
      [`[includeIf "gitdir/i:${gitFolder}"]\n\tpath = ${basename(exception)}\n`, false],
      ['', true],
    ] as const) {
      process.env.GIT_CONFIG_SYSTEM = isSystem ? user : empty;
      process.env.GIT_CONFIG_GLOBAL = isSystem ? empty : user;

      const what = `${setting} ${more} ${isSystem ? 'system' : 'user'}`;
      writeFileSync(exception, `[core]\n\tsymlinks = ${other[setting]}\n\tlongpaths = false\n`);
      writeFileSync(user, `[core]\n\tsymlinks = ${setting}\n\tlongpaths = true\n${more}`);
      const read = execFileSync(gitPath(), ['-C', world.repository, 'config', 'core.symlinks'], {
        encoding: 'utf8',
      }).trim();
      assert.equal(read, more === '' ? setting : other[setting], what);
      const settings = () =>
        [ownConfig, user, empty, exception].map((file) => readFileSync(file, 'utf8'));
      const before = settings();
      // Among them the folder of the registrations and a configuration for a worktree alone.
      const names = () => readdirSync(dirname(ownConfig)).sort();
      const namesBefore = names();
      const leavesNothing = () => {
        assert.equal(worktrees(), 1, what);
        assert.deepEqual(settings(), before, what);
        assert.deepEqual(
          names().filter((name) => /^(?:worktrees|config)/u.test(name)),
          namesBefore.filter((name) => /^(?:worktrees|config)/u.test(name)),
          what,
        );
      };

      const holds = async (checkout: string, commit: string) => {
        for (const path of ['HomebrewFormula', longLink])
          assert.equal(
            lstatSync(join(checkout, path)).isSymbolicLink(),
            setting === 'true',
            `${path}: ${what}`,
          );
        assert.equal(readFileSync(join(checkout, long), 'utf8'), 'content\n');
        const ask = () => workingTreeDifference({ repository: checkout, git: gitPath() }, commit);
        assert.equal(await ask(), null, what);
        writeFileSync(join(checkout, long), 'cOntent\n');
        assert.equal(await ask(), 'dirty_tree', what);
        writeFileSync(join(checkout, long), 'content\n');
        assert.equal(await ask(), null, what);
      };
      let confirmed = '';
      const exit = await confirm(
        world.host,
        request(world, head),
        async (_host, checkout, merge) => {
          confirmed = checkout.repository;
          await holds(confirmed, merge.commit);
          return EXIT.passed;
        },
      );
      assert.equal(exit, EXIT.passed, what);
      assert.ok(confirmed !== '' && !existsSync(confirmed), what);
      // Asked here, because the end of the next checkout would clean up after this one.
      leavesNothing();
      // The command from end to end, looked at while it asks for the tests of its checkout.
      const checkouts = join(world.host.home, '.temrax', 'state', 'verify', 'confirm');
      const seen: string[] = [];
      const host = {
        ...world.host,
        execution: (slot: string) => {
          if (basename(slot) !== 'adapter') return world.host.execution(slot);
          return async (...args: Parameters<typeof adapter>) => {
            const { cwd } = args[0];
            if (dirname(cwd) === checkouts) {
              seen.push(cwd);
              const made = ['-C', cwd, 'rev-parse', 'HEAD'];
              await holds(cwd, execFileSync(gitPath(), made, { encoding: 'utf8' }).trim());
            }
            return adapter(...args);
          };
        },
      };
      assert.equal(await run(confirmLine(world, head), host), EXIT.passed, what);
      assert.equal(world.line().outcome, 'confirmed', what);
      assert.ok(seen.length > 0, what);
      assert.deepEqual(readdirSync(checkouts), [], what);
      leavesNothing();

      const gate = join(world.root, 'gate-checkout');
      await addCheckout(repository, head, gate);
      try {
        await holds(gate, head);
      } finally {
        await removeCheckout(repository, gate);
      }
      assert.equal(existsSync(gate), false);
      leavesNothing();
    }
});

test('with settings of the user or the system that nobody can read both checkouts write links in the way of Git', async (t) => {
  if (!linksToFiles(t)) return;
  const world = teamWorld(t);
  symlinkSync('README.md', join(world.repository, 'link.md'));
  git(world, 'add', 'link.md');
  git(world, ...author, 'commit', '--quiet', '-m', 'add a tracked link');
  const head = headOf(world);
  assert.match(git(world, 'ls-tree', head, 'link.md'), /^120000 /u);
  const names = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const empty = join(world.root, 'empty.settings');
  writeFileSync(empty, '');
  delete process.env.GIT_CONFIG_NOSYSTEM;
  const isLink = (checkout: string) => lstatSync(join(checkout, 'link.md')).isSymbolicLink();
  // The way of Git is what it writes by itself when nobody has set anything: a link, on Windows the text.
  process.env.GIT_CONFIG_GLOBAL = empty;
  process.env.GIT_CONFIG_SYSTEM = empty;
  const plain = join(world.root, 'plain-checkout');
  git(world, 'worktree', 'add', '--quiet', '--detach', plain, head);
  const wayOfGit = isLink(plain);
  if (process.platform !== 'win32') assert.ok(wayOfGit);
  git(world, 'worktree', 'remove', '--force', plain);
  // The value would be another one if it could be read.
  const unparsed = join(world.root, 'broken.settings');
  writeFileSync(unparsed, `[core]\n\tsymlinks = ${String(!wayOfGit)}\n[core\n`);
  // No system reads a folder as a file, and Windows answers as for a file without the right to read it.
  const folder = join(world.root, 'folder.settings');
  mkdirSync(folder);
  const denied = join(world.root, 'denied.settings');
  writeFileSync(denied, `[core]\n\tsymlinks = ${String(!wayOfGit)}\n`);
  chmodSync(denied, 0o000);
  const isDenied = process.platform !== 'win32' && process.getuid?.() !== 0;
  if (isDenied) assert.throws(() => readFileSync(denied), { code: 'EACCES' });
  const noBoolean = join(world.root, 'other.settings');
  writeFileSync(noBoolean, '[core]\n\tsymlinks = maybe\n');
  // What Git answers on the setting with this file in this place and nothing in the other one.
  const answer = (scope: (typeof names)[number], file: string) => {
    process.env.GIT_CONFIG_GLOBAL = empty;
    process.env.GIT_CONFIG_SYSTEM = empty;
    process.env[scope] = file;
    const ask = ['-C', world.repository, 'config', '--type=bool', '--get', 'core.symlinks'];
    const { status, stdout } = spawnSync(gitPath(), ask, { encoding: 'utf8' });
    return [status, stdout];
  };
  const repository = { repository: world.repository, git: gitPath() };
  for (const scope of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const)
    for (const [file, like, ofText] of [
      // The text of a link is clean only where Git answers on the setting for it. It gives no answer
      // beside a file that it cannot parse, and the one of the repository beside one that it cannot read.
      [unparsed, noBoolean, 'dirty_tree'],
      [folder, empty, null],
      // Without the right to read it, Git goes on past the user's file and stops at the system's.
      ...(isDenied
        ? ([[denied, scope === 'GIT_CONFIG_GLOBAL' ? empty : noBoolean, null]] as const)
        : []),
    ] as const) {
      const control = answer(scope, like);
      assert.deepEqual(answer(scope, file), control, `${scope} ${file}`);
      const what = `${scope} ${file}`;
      const holds = async (checkout: string, commit: string) => {
        assert.equal(isLink(checkout), wayOfGit, what);
        const target = { repository: checkout, git: gitPath() };
        assert.equal(await workingTreeDifference(target, commit), wayOfGit ? null : ofText, what);
      };
      let confirmed = '';
      const exit = await confirm(
        world.host,
        request(world, head),
        async (_host, checkout, merge) => {
          confirmed = checkout.repository;
          await holds(confirmed, merge.commit);
          return EXIT.passed;
        },
      );
      assert.equal(exit, EXIT.passed, what);
      assert.ok(confirmed !== '' && !existsSync(confirmed), what);
      const gate = join(world.root, 'gate-checkout');
      await addCheckout(repository, head, gate);
      await holds(gate, head);
      await removeCheckout(repository, gate);
      assert.equal(existsSync(gate), false, what);
    }
});

test('no program of the user or the repository starts while a checkout is made, though plain Git starts each', async (t) => {
  const world = teamWorld(t);
  const repository = { repository: world.repository, git: gitPath() };
  writeFileSync(join(world.repository, '.gitattributes'), 'filtered.txt filter=example\n');
  writeFileSync(join(world.repository, 'filtered.txt'), 'content\n');
  git(world, 'add', '.gitattributes', 'filtered.txt');
  git(world, ...author, 'commit', '--quiet', '-m', 'add a filtered file');
  const head = headOf(world);

  const slashed = (path: string) => path.replaceAll('\\', '/');
  const markers = join(world.root, 'markers');
  const hooks = join(world.root, 'user-hooks');
  mkdirSync(markers);
  mkdirSync(hooks);
  const program = (file: string, name: string, more: string) => {
    writeFileSync(file, `#!/bin/sh\necho x > "${slashed(join(markers, name))}"\n${more}`);
    chmodSync(file, 0o755);
    return slashed(file);
  };
  const smudge = program(join(world.root, 'smudge.sh'), 'smudge', 'cat\n');
  const monitor = program(join(world.root, 'monitor.sh'), 'monitor', 'exit 1\n');
  program(join(hooks, 'post-checkout'), 'hook', '');
  const user = join(world.root, 'user.gitconfig');
  const lines = [
    `[core]\n\thooksPath = "${slashed(hooks)}"\n\tfsmonitor = "${monitor}"`,
    `[filter "example"]\n\tsmudge = "${smudge}"\n\trequired = true\n`,
  ];
  writeFileSync(user, lines.join('\n'));
  const own = { GIT_CONFIG_GLOBAL: user, GIT_CONFIG_NOSYSTEM: '1' };
  const saved = Object.keys(own).map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, own);

  const startsInPlainGit = (...expected: string[]) => {
    const plain = join(world.root, 'plain');
    git(world, 'worktree', 'add', '--detach', plain, head);
    assert.deepEqual(readdirSync(markers).sort(), expected);
    git(world, 'worktree', 'remove', '--force', plain);
    rmSync(markers, { recursive: true });
    mkdirSync(markers);
  };
  startsInPlainGit('hook', 'monitor', 'smudge');

  const holds = async (checkout: string, commit: string) => {
    assert.equal(readFileSync(join(checkout, 'filtered.txt'), 'utf8'), 'content\n');
    const target = { repository: checkout, git: gitPath() };
    assert.equal(await workingTreeDifference(target, commit), null);
  };
  const adds = async (what: string) => {
    const checkout = join(world.root, 'gate-checkout');
    await addCheckout(repository, head, checkout);
    try {
      await holds(checkout, head);
    } finally {
      await removeCheckout(repository, checkout);
    }
    assert.deepEqual(readdirSync(markers), [], what);
  };
  await adds('of the user');
  const exit = await confirm(world.host, request(world, head), async (_host, made, merge) => {
    await holds(made.repository, merge.commit);
    return EXIT.passed;
  });
  assert.equal(exit, EXIT.passed);
  assert.deepEqual(readdirSync(markers), [], 'confirm');

  writeFileSync(user, '');
  mkdirSync(join(world.repository, '.git', 'hooks'), { recursive: true });
  program(join(world.repository, '.git', 'hooks', 'post-checkout'), 'hook', '');
  git(world, 'config', 'core.fsmonitor', monitor);
  startsInPlainGit('hook', 'monitor');
  await adds('of the repository');
});
