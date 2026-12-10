// `temrax verify confirm` (stage 1b, REQ-VERIFY-024) on an invented project: the architect confirms
// the merge predicted for a pull request's head in a version-2 plan approval that names the
// subject; a conflict, a path outside the contract's scope and an invalid head are refused before
// anything is stored, each with its twin. No network, no port; every name and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readApproval } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, CONTRACT, verifyWorld, type VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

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

test('confirm: the architect confirms the predicted merge; the approval names its subject, and the worktree is gone', async (t) => {
  const world = verifyWorld(t);
  const head = headOf(world);
  assert.equal(await run(confirmLine(world, head), world.host), EXIT.passed);
  const line = world.line();
  assert.equal(line.outcome, 'confirmed', JSON.stringify(line));
  const tree = git(world, 'merge-tree', '--write-tree', world.base, head).split('\n')[0];
  assert.deepEqual(line.subject, { base: world.base, head, tree });
  const approval = await readApproval(store(world), line.approval);
  assert.ok(approval !== null);
  assert.equal(approval.schemaVersion, 2);
  assert.deepEqual(approval.schemaVersion === 2 ? approval.subject : null, line.subject);
  assert.deepEqual(approval.approver, { role: 'architect', profile: 'example-architect' });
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
  const world = verifyWorld(t);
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
  const world = verifyWorld(t);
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
  const world = verifyWorld(t);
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
  const world = verifyWorld(t);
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
