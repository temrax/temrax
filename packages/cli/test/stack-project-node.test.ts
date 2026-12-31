// REQ-STACK-007. The Linux x64 bin/node digest comes from the verified 24.12.0 archive.
// See docs/delivery/verify-evidence.md for the archive checksum and reproduction command.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { stackAdapterProgram } from '../src/stacks.ts';
import { APPROVE, PROJECT, verifyWorld } from './support/verify.ts';

const projectNodeSha256 = '16143bdaa79716e871d3d9b2f50ce680bca293eba7f0c3fc1d004ed2258fc839';

test('the adapter runs on Node 26 and the project on approved Node 24.12.0', async (t) => {
  const minimum = process.env.TEMRAX_TEST_NODE_24;
  if (minimum === undefined)
    return t.skip('Set TEMRAX_TEST_NODE_24 to the Linux x64 Node 24.12.0 executable');
  assert.match(process.versions.node, /^26\./u);
  assert.ok(isAbsolute(minimum), 'TEMRAX_TEST_NODE_24 must name an absolute path');
  const node = realpathSync.native(minimum);
  const adapterNode = realpathSync.native(process.execPath);
  assert.notEqual(node, adapterNode);
  assert.ok(statSync(node).isFile());
  accessSync(node, constants.X_OK);
  assert.equal(hash('sha256', readFileSync(node)), projectNodeSha256, 'project Node SHA-256');

  const witness = `import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
test('project runtime', () => {
  assert.equal(process.versions.node, '24.12.0');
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
  const adapterExecutables = new Set<string>();
  const host: Host = {
    ...world.host,
    // Here the real program is what the test is about.
    node: process.execPath,
    execution(slot) {
      const execute = world.host.execution(slot);
      return (command) => {
        if (command.args[0] === stackAdapterProgram())
          adapterExecutables.add(realpathSync.native(command.executable));
        return execute(command);
      };
    },
  };
  const project = [...world.shared(), '--node', node];
  assert.equal(await run(['verify', 'approve', ...project, ...APPROVE], host), EXIT.passed);
  const approved = ['--approval', world.line().approval];
  // Different executable bytes break the profile before a command can start.
  assert.equal(
    await run(['verify', 'run', ...world.shared(), '--node', adapterNode, ...approved], host),
    EXIT.domainBlocked,
  );
  assert.deepEqual(world.line().admission.fields, ['profile', 'scaffold']);
  assert.equal(world.line().counts.fresh, 0);
  assert.equal(await run(['verify', 'run', ...project, ...approved], host), EXIT.passed);
  assert.deepEqual([...adapterExecutables], [adapterNode]);
  assert.equal(world.line().counts.passed, 1);
  assert.equal(world.line().counts.cases, 1);
});
