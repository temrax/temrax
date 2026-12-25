// REQ-GATE-017. The command must choose the path from the trusted base and the
// target's own queue status. No platform call leaves the recorded runner.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { teamMergePath } from '@temrax/core/vcs';
import { openLocalVcs } from '@temrax/vcs-local';
import { contractHead } from '../../gate/test/support/world.ts';
import { adapter, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { gateWorld, git, PULL, teamGateConfig, type GateWorld } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const lock = 'refs/temrax/merge-locks/main';
let world: GateWorld;
before(async (t) => {
  assert.ok('after' in t);
  world = await gateWorld(t, {
    config: teamGateConfig,
    contract: { ...contractHead({ risks: [], surfaces: [] }), criteria: [] },
  });
});

function args() {
  const line = world.gateArgs();
  line.splice(line.indexOf('--checkout'), 2);
  return line;
}

test('the team base refuses none before a lock, confirmation or doctor probe', async () => {
  const ci = ['--ci', 'none'];
  const host = { ...world.host, execution: () => assert.fail('no launch') };
  assert.equal(await world.run([...args(), ...ci], host), EXIT.refused);
  assert.equal(world.last().refusal, 'team_ci_required');
  assert.equal(world.tip(lock), null);
  assert.equal(world.tip('refs/temrax/decisions'), null);
  const confirm = [
    'verify',
    'confirm',
    '--repository',
    world.bare,
    '--git',
    gitPath(),
    '--base',
    world.base,
    '--head',
    world.head,
    '--contract',
    world.contractFile,
    '--approver-profile',
    'architect',
    '--evidence',
    'plan.md:1',
    ...ci,
  ];
  assert.equal(await world.run(confirm, host), EXIT.refused);
  assert.equal(world.last().refusal, 'team_ci_required');
  const doctor = [
    'doctor',
    '--verify-repository',
    world.bare,
    '--verify-base',
    world.base,
    '--git',
    gitPath(),
    ...ci,
  ];
  assert.equal(await world.run(doctor, host), EXIT.domainBlocked);
  assert.deepEqual(world.last().checks, [
    {
      id: 'ci.adapter',
      status: 'blocked',
      reason: 'team_ci_required',
      detail: { provider: 'none' },
    },
  ]);
});

test('the matrix names local substitutes and requires both publication guarantees', async () => {
  const { capabilities } = await world.vcs.readTarget(PULL);
  assert.deepEqual(capabilities, {
    queue: 'serialized-merge',
    requiredCheck: 'local-gate',
    checkStatusWithSha: 'local-ci',
    draftStatus: 'available',
    codeOwnerApproval: 'blocked',
    soleWriter: 'single-user-repository',
    conditionalUpdate: 'available',
  });
  assert.equal(teamMergePath(capabilities), 'serialized');
  assert.equal(teamMergePath({ ...capabilities, soleWriter: 'blocked' }), 'blocked');
  assert.equal(teamMergePath({ ...capabilities, conditionalUpdate: 'blocked' }), 'blocked');
  git(world.bare, ['config', 'temrax.mergeQueue', 'true']);
  try {
    const queued = await openLocalVcs(world.bare);
    const target = await queued.readTarget(PULL);
    assert.equal(target.capabilities.queue, 'local-queue');
    assert.equal(teamMergePath(target.capabilities), 'queue');
    assert.equal(await world.run(world.gateArgs()), EXIT.refused, JSON.stringify(world.last()));
    assert.equal(world.last().refusal, 'queue_gate_selected');
  } finally {
    git(world.bare, ['config', '--unset', 'temrax.mergeQueue']);
  }
});

test('GitHub uses a queue if present and blocks a team delivery without one', async () => {
  const pull = { headRefOid: world.head, baseRef: { target: { oid: world.base } } };
  const github = platform({
    read: (n) => ok(pullAnswer(pull, n === 1 ? {} : { mergeQueue: null })),
  });
  const vcs = adapter(github.runner, { repository: world.bare, git: gitPath() });
  const { capabilities } = await vcs.readTarget(PULL);
  assert.deepEqual(capabilities, {
    queue: 'available',
    requiredCheck: 'available',
    checkStatusWithSha: 'available',
    draftStatus: 'available',
    codeOwnerApproval: 'available',
    soleWriter: 'blocked',
    conditionalUpdate: 'blocked',
  });
  assert.equal(teamMergePath(capabilities), 'queue');
  assert.equal(teamMergePath((await vcs.readTarget(PULL)).capabilities), 'blocked');
  const host = { ...world.host, github: () => github.runner };
  const line = [...args(), '--vcs', 'github', '--gh', join(world.world.root, 'gh-stand-in')];
  const implicit = [...line];
  implicit.splice(implicit.indexOf('--green'), 2);
  assert.equal(await world.run(implicit, host), EXIT.refused);
  assert.equal(world.last().refusal, 'missing_option');
  assert.equal(await world.run(line, host), EXIT.domainBlocked, JSON.stringify(world.last()));
  assert.equal(world.last().outcome, 'blocked');
  assert.equal(world.last().merge.refused, 'queue_required');
  assert.match(world.last().hint, /^This landing needs the merge queue .* Team mode always does/u);
  assert.equal(world.last().judgements, 0);
  assert.equal(github.enqueues().length, 0);
  assert.equal(github.advances().length, 0);
});

test('a held target stops before judgement and a free one still requires green evidence', async () => {
  const pull = await world.vcs.read(PULL);
  await world.vcs.withMergeLock(pull, 'fast-forward', async () => {
    const token = world.tip(lock);
    assert.equal(await world.run(world.gateArgs()), EXIT.jobBlocked, JSON.stringify(world.last()));
    assert.equal(world.last().merge.refused, 'lock_held');
    assert.equal(world.last().judgements, 0);
    assert.equal(world.tip(lock), token);
  });
  assert.equal(
    await world.run([...args(), '--ci', 'github-actions']),
    EXIT.domainBlocked,
    JSON.stringify(world.last()),
  );
  const line = world.last();
  assert.equal(line.outcome, 'blocked');
  assert.equal(line.judgements, 1);
  assert.equal(line.decision.effectLevel, 'required');
  assert.deepEqual(
    line.decision.reasons.map(({ code }: { code: string }) => code),
    ['verify_missing'],
  );
  assert.equal(line.tree, git(world.bare, ['rev-parse', world.head + '^{tree}']));
  assert.equal(world.main(), world.base);
  assert.equal(world.tip(lock), null);
  assert.equal(git(world.bare, ['worktree', 'list', '--porcelain']).split('\n\n').length, 2);
});
