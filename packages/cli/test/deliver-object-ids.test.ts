// A delivery reads the settings of its base from Git objects, and each object has to hold what its
// ID names. The repositories, the servers and the accounts are invented.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { projectText } from '../../gate/test/support/world.ts';
import {
  looseFile,
  objectFile,
  swapObjectFile,
} from '../../supervisor/test/support/loose-objects.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { setup } from './support/delivery.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const configurationFile = 'temrax.config.json';
const settings = (reviewed: readonly string[]) =>
  projectText({
    required: reviewed.length > 0 ? [{ role: 'review', paths: reviewed }] : [],
    gateEffect: 'required',
    extra: { evidence: { verify: { effectLevel: 'required' } } },
  });

/** The project's test writes the file that the order beside the checkout names, when there is one. */
const files = {
  ...VERIFIED_PROJECT,
  'AGENTS.md': 'one\n',
  'test/a.test.mjs': `import test from 'node:test';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
test('passes', () => {
  const order = new URL('../../order.json', import.meta.url);
  if (!existsSync(order)) return;
  const { file, bytes } = JSON.parse(readFileSync(order, 'utf8'));
  chmodSync(file, 0o644);
  writeFileSync(file, Buffer.from(bytes, 'base64'));
});
`,
};

for (const moment of ['never', 'before the delivery', 'while the tests run'] as const)
  test(`an object whose content does not match its ID is refused; changed ${moment}`, async (t) => {
    const configText = settings(['AGENTS.md']);
    const { world, row, hostFor, service } = await setup(t, 'reviewed', false, {
      configText,
      files,
    });
    const { work, base } = world;
    git(work, ['reset', '--quiet', '--hard', base]);
    writeFileSync(join(work, 'AGENTS.md'), 'two\n');
    writeFileSync(join(work, configurationFile), configText + '\n');
    git(work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-am', 'Change both files']);
    row.head = git(work, ['rev-parse', 'HEAD']);
    const object = git(work, ['rev-parse', `${base}:${configurationFile}`]);
    const bytes = objectFile('blob', settings([]));
    if (moment === 'before the delivery') swapObjectFile(work, object, bytes);
    if (moment === 'while the tests run')
      writeFileSync(
        join(work, '..', 'order.json'),
        JSON.stringify({ file: looseFile(work, object), bytes: bytes.toString('base64') }),
      );

    const host = hostFor([row]);
    const delivery = project(host, work, gitPath()).then((target) => deliverProject(host, target));
    if (moment === 'never') {
      // The valid twin: the settings are read, and they ask for a review.
      assert.equal(await delivery, EXIT.domainBlocked);
      const { decision } = JSON.parse(world.world.lines.at(-1)!);
      assert.equal(decision.reasons[0].code, 'assignment_missing');
    } else if (moment === 'while the tests run') {
      // The command read and checked the settings before the tests. The gate reads the object anew.
      assert.equal(await delivery, EXIT.jobBlocked);
      const { outcome, reason, decision, merge } = JSON.parse(world.world.lines.at(-1)!);
      assert.deepEqual(
        [outcome, reason.code, decision, merge],
        ['refused', 'git_failed', null, null],
      );
    } else await assert.rejects(delivery, { code: 'git_failed', message: /Run "git fsck"/u });
    assert.deepEqual(service.advances(), []);
  });

test('an object whose content does not match its ID is refused on another Git host', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t, {
    requiredReviews: [{ role: 'review', paths: ['src/'] }],
  });
  const { work, base, head } = world;
  const state = {
    defaultBranch: 'main',
    targetTip: base,
    branchName: branch,
    branchTip: head,
  };
  const deliver = () => invoke({ ...world.host, gitPush: () => makeFakeRemote(state).runner });
  const object = git(work, ['rev-parse', `${base}:${configurationFile}`]);
  const restore = swapObjectFile(work, object, objectFile('blob', settings([])));
  const changed = await deliver();
  assert.equal(changed.answer.refusal, 'git_failed');
  // The valid twin: the settings are read, and they ask for something this way does not offer.
  restore();
  const intact = await deliver();
  assert.equal(intact.answer.refusal, 'delivery_mode');
  assert.equal(state.targetTip, base);
});
