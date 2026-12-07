// `temrax verify` on one host for two invented repositories: their green runs share the host's home
// and state and do not disturb each other. The shared fixtures are in support/verify.ts. No network,
// no port; every name and value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { APPROVE, verifyWorld, type VerifyWorld } from './support/verify.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'green runs of two repositories on one host do not disturb each other',
  helperOptions(),
  async (t) => {
    const first = verifyWorld(t);
    const second = verifyWorld(t);
    // One host: the second repository's commands share the first one's home and state.
    const host = { ...second.host, home: first.home };
    const green = async (world: VerifyWorld, on = world.host) => {
      assert.equal(await run(['verify', 'approve', ...world.shared(), ...APPROVE], on), 0);
      const approval = JSON.parse(world.lines.at(-1)!).approval;
      assert.equal(await run(['verify', 'run', ...world.shared(), '--approval', approval], on), 0);
      const ran = JSON.parse(world.lines.at(-1)!);
      return [ran.outcome, ran.reason, ran.stopped];
    };
    assert.deepEqual(await green(first), ['passed', null, null]);
    assert.deepEqual(await green(second, host), ['passed', null, null]);
    // And again in the first, after the second's green run.
    assert.deepEqual(await green(first), ['passed', null, null]);
  },
);
