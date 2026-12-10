// `temrax gate queue-plan`, job P of the queue run (stage 1b, row M7.6a): without a confirmation it
// plans nothing; with the architect's confirmation of the predicted merge it plans the group commit
// from a read-only work tree, on the confirmed base and tree, and writes P's artifact folder for V.
// The stack adapter runs through the supervisor: Linux only on the author's host. Invented values.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseCiRecord } from '@temrax/schema/ci';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, verifyWorld, type VerifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

const git = (world: VerifyWorld, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8' }).trim();

/** The group commit the queue forms: the merge's tree on the base, one parent (a squash). */
function groupCommit(world: VerifyWorld, head: string): { group: string; tree: string } {
  const tree = git(world, 'merge-tree', '--write-tree', world.base, head).split('\n')[0]!;
  const group = git(
    world,
    '-c',
    'user.name=Toy Queue',
    '-c',
    'user.email=queue@example.invalid',
    'commit-tree',
    tree,
    '-p',
    world.base,
    '-m',
    'Toy group',
  );
  return { group, tree };
}

function planLine(world: VerifyWorld, head: string, group: string, out: string): string[] {
  return [
    'gate',
    'queue-plan',
    '--repository',
    world.repository,
    '--repository-name',
    'toy-owner/toy-repo',
    '--pull-request',
    '7',
    '--base',
    world.base,
    '--head',
    head,
    '--group',
    group,
    '--contract',
    world.contract,
    '--run-id',
    '4711',
    '--attempt',
    '1',
    '--workflow-ref',
    'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main',
    '--workflow-sha',
    world.base,
    '--pin-tag',
    'pin-12',
    '--pin-commit',
    world.base,
    '--out',
    out,
    '--git',
    gitPath(),
  ];
}

test('queue-plan: no confirmation plans nothing; the confirmed head plans the group commit for V', async (t) => {
  const world = verifyWorld(t);
  const head = git(world, 'rev-parse', 'HEAD');
  const { group, tree } = groupCommit(world, head);
  // Before the confirmation: nothing to plan, nothing written.
  const early = join(world.root, 'plan-early');
  assert.equal(await run(planLine(world, head, group, early), world.host), EXIT.domainBlocked);
  assert.equal(world.line().reason, 'confirmation_missing');
  assert.equal(existsSync(early), false);
  // The architect confirms the predicted merge.
  const confirm = ['verify', 'confirm', ...world.shared(), '--head', head, ...APPROVE];
  assert.equal(await run(confirm, world.host), EXIT.passed);
  const confirmation = world.line().approval;
  // P plans the group commit: the confirmed base and tree, the confirmed groups.
  const out = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.passed);
  const answer = world.line();
  assert.equal(answer.outcome, 'planned', JSON.stringify(answer));
  assert.equal(answer.path, 'correspondence');
  assert.equal(answer.confirmation, confirmation);
  const manifest = parseCiRecord(
    readFileSync(join(out, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  assert.deepEqual(manifest.subject, { base: world.base, head, group, tree, pullRequest: 7 });
  assert.equal(manifest.binding.head, group);
  assert.equal(manifest.confirmation, confirmation);
  assert.ok(manifest.obligations.length > 0);
  // Every carried record is a file under the digest of its bytes, and nothing else is there.
  const files = readdirSync(join(out, 'evidence')).sort();
  assert.deepEqual(files, manifest.records);
  for (const name of files)
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(out, 'evidence', name)))
        .digest('hex'),
      name,
    );
  // The folder exists now: a second plan into it is refused.
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.refused);
});
