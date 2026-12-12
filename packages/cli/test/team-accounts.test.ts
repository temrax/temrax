// The terminal supplies consent only. The bench supplies the acting account.
import assert from 'node:assert/strict';
import test from 'node:test';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { readApproval } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { gateWorld, git } from './support/gate-world.ts';
import { APPROVE, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

test('typing a listed account cannot accept for a different credential', async (t) => {
  const world = await gateWorld(t, { config: { extra: teamProject } });
  const accept = async (reply: string) =>
    world.run(world.acceptArgs(['--surface', 'screens']), {
      ...world.host,
      terminal: () => ({ show: () => {}, ask: async () => reply }),
    });
  const set = (login: string) => git(world.bare, ['config', '--local', 'temrax.account', login]);
  set('other');
  assert.equal(await accept('toy-owner'), EXIT.domainBlocked);
  assert.equal(await accept('yes'), EXIT.domainBlocked);
  assert.equal(world.last().reason.code, 'approver_unlisted');
  assert.equal(world.tip('refs/temrax/acceptances'), null);
  set('Toy-Owner');
  assert.equal(await accept('yes'), EXIT.passed, JSON.stringify(world.last()));
  assert.equal(world.last().account, 'Toy-Owner');
  assert.equal(world.last().provenance, 'interactive-vcs-account');
});

test('approve and confirm resolve the bench account from the common repository', async (t) => {
  const world = verifyWorld(t, { schemaVersion: 5, ...teamProject });
  const target = { repository: world.repository, git: gitPath(), ref: 'refs/temrax/approvals' };
  const approve = ['verify', 'approve', ...world.shared(), ...APPROVE];
  assert.equal(await run(approve, world.host), EXIT.refused);
  assert.equal(world.line().refusal, 'account_unavailable');
  git(world.repository, ['config', '--local', 'temrax.account', 'toy-owner']);
  assert.equal(await run(approve, world.host), EXIT.passed, JSON.stringify(world.line()));
  const plan = await readApproval(target, world.line().approval);
  assert.ok(plan?.schemaVersion === 3);
  assert.equal(plan.subject, null);
  assert.equal(plan.approver.account, 'toy-owner');

  const subject = [...world.shared(), '--head', world.candidate];
  const status = ['verify', 'confirmation', ...subject];
  assert.equal(await run(status, world.host), EXIT.domainBlocked);
  assert.equal(
    await run(['verify', 'confirm', ...subject, ...APPROVE, '--growth-approved'], world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  const confirmed = await readApproval(target, world.line().approval);
  assert.ok(confirmed?.schemaVersion === 3);
  assert.deepEqual(confirmed.subject, world.line().subject);
  assert.equal(confirmed.approver.account, 'toy-owner');
  assert.equal(confirmed.growth.approver?.account, 'toy-owner');
  assert.equal(await run(status, world.host), EXIT.passed);
});
