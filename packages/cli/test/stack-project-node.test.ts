// REQ-STACK-007. The CI matrix exercises each project line. With both installed, run the
// adapter on 26 and point --node at 24.12.0 to exercise both in the same verification.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';

test('the node stack runs the project on its approved Node executable', async (t) => {
  const minimum = process.env.TEMRAX_TEST_NODE_24;
  const node = realpathSync.native(minimum ?? process.execPath);
  const version = minimum ? '24.12.0' : process.versions.node;
  if (minimum) assert.match(process.versions.node, /^26\./u);
  const witness = `import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
test('project runtime', () => {
  assert.equal(process.versions.node, ${JSON.stringify(version)});
  assert.equal(realpathSync.native(process.execPath), ${JSON.stringify(node)});
});
`;
  const world = verifyWorld(
    t,
    {
      schemaVersion: 4,
      evidence: { verify: { effectLevel: 'required' } },
    },
    { ...PROJECT, 'test/a.test.mjs': witness },
  );
  const project = [...world.shared(), '--node', node];
  assert.equal(await run(['verify', 'approve', ...project, ...APPROVE], world.host), EXIT.passed);
  const approved = ['--approval', world.line().approval];
  // Different executable bytes break the profile before a command can start.
  const other = minimum ? process.execPath : gitPath();
  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--node', other, ...approved], world.host),
    EXIT.domainBlocked,
  );
  assert.deepEqual(world.line().admission.fields, ['profile', 'scaffold']);
  assert.equal(world.line().counts.fresh, 0);
  assert.equal(await run(['verify', 'run', ...project, ...approved], world.host), EXIT.passed);
  assert.equal(world.line().counts.passed, 1);
  assert.equal(world.line().counts.cases, 1);
});
