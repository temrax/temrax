// `temrax gate queue-plan`, job P of the queue run (stage 1b, row M7.6a): without a confirmation it
// plans nothing; with the architect's confirmation of the predicted merge it plans the group commit
// from a read-only work tree, on the confirmed base and tree, and writes P's artifact folder for V.
// The stack adapter runs through the supervisor: Linux only on the author's host. Invented values.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { judgeVerifyRun, verifyArtifactName } from '@temrax/gate';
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

test('queue run: P plans, V runs in its own checkout of the group commit, G judges V verified', async (t) => {
  const world = verifyWorld(t);
  const head = git(world, 'rev-parse', 'HEAD');
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  const confirm = ['verify', 'confirm', ...world.shared(), '--head', head, ...APPROVE];
  assert.equal(await run(confirm, world.host), EXIT.passed);
  // P.
  const planFolder = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, planFolder), world.host), EXIT.passed);
  // V, in a throwaway clone at the group commit.
  const checkout = join(world.root, 'v');
  execFileSync(gitPath(), ['clone', '--quiet', '--no-local', world.repository, checkout]);
  execFileSync(gitPath(), ['-C', checkout, 'checkout', '--quiet', '--detach', group]);
  const vOut = join(world.root, 'v-artifact');
  const vRun = (repository: string, plan: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    repository,
    '--plan',
    plan,
    '--out',
    out,
    '--git',
    gitPath(),
  ];
  // Twins before the run: a checkout that is not the group commit; a plan record not under its digest.
  assert.equal(
    await run(vRun(world.repository, planFolder, join(world.root, 'v-wrong')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'checkout_mismatch');
  const tampered = join(world.root, 'plan-tampered');
  cpSync(planFolder, tampered, { recursive: true });
  const someRecord = readdirSync(join(tampered, 'evidence'))[0]!;
  writeFileSync(join(tampered, 'evidence', someRecord), '{}');
  assert.equal(
    await run(vRun(checkout, tampered, join(world.root, 'v-tampered')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'plan_unreadable');
  assert.equal(
    await run(vRun(checkout, planFolder, vOut), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().outcome, 'ran');
  // G: P's plan and its records, V's artifact as the collection hands it over.
  const plan = parseCiRecord(
    readFileSync(join(planFolder, 'manifest.json'), 'utf8'),
    'ci-verify-plan',
  );
  const records = new Map(
    readdirSync(join(planFolder, 'evidence')).map((name) => [
      name,
      readFileSync(join(planFolder, 'evidence', name), 'utf8'),
    ]),
  );
  const artifact = {
    name: verifyArtifactName(1),
    content: {
      manifest: readFileSync(join(vOut, 'manifest.json'), 'utf8'),
      files: new Map(
        readdirSync(join(vOut, 'evidence')).map((name) => [
          name,
          new Uint8Array(readFileSync(join(vOut, 'evidence', name))),
        ]),
      ),
    },
  };
  const context = {
    repository: plan.repository,
    run: plan.run,
    workflow: plan.workflow,
    subject: plan.subject,
    pin: plan.pin,
  };
  const judged = judgeVerifyRun(context, plan, records, [artifact]);
  assert.equal(judged.status, 'verified', JSON.stringify(judged));
  // Its twin: the same artifact judged for another attempt of the run is missing.
  assert.deepEqual(
    judgeVerifyRun({ ...context, run: { ...context.run, attempt: 2 } }, plan, records, [artifact]),
    { status: 'refused', code: 'artifact_missing' },
  );
});
