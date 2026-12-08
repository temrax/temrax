// Claim 7 for the gate (REQ-GATE-001, REQ-OBS-001): the same decision with the observer healthy,
// absent and broken. The observer writes its namespace in the checkout and its refs in the shared
// repository; the gate reads neither, so every state gives the same decision record, reasons,
// outcome and exit. The observer states themselves are in support/claim-7.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { STEP } from './support/claim-7.ts';
import { gateWorld, git } from './support/gate-world.ts';
import type { GateWorld } from './support/gate-world.ts';

type ObserverState = 'absent' | 'healthy' | 'broken';

const NAMESPACE = ['.temrax', 'observation'];

/** Puts the observer of the world into `state`; answers the host environment's extra variables. */
function observerIn(world: GateWorld, state: ObserverState): Record<string, string> {
  rmSync(join(world.checkout, '.temrax'), { recursive: true, force: true });
  const refs = git(world.bare, ['for-each-ref', '--format=%(refname)', 'refs/temrax/observation/']);
  for (const ref of refs.split('\n').filter(Boolean)) git(world.bare, ['update-ref', '-d', ref]);
  rmSync(join(world.bare, 'refs', 'temrax', 'observation'), { recursive: true, force: true });
  if (state === 'absent') return {};
  if (state === 'healthy') {
    // The real observer journals into both destinations, as during any command.
    const outcomes = join(world.world.root, 'observer-outcomes.jsonl');
    execFileSync(process.execPath, [STEP, world.checkout, outcomes], {
      stdio: 'ignore',
      windowsHide: true,
    });
    assert.notEqual(
      git(world.bare, ['for-each-ref', '--format=%(refname)', 'refs/temrax/observation/']),
      '',
      'the observer journaled into the shared repository',
    );
    return { TEMRAX_OBS_OBSERVATION_EXAMPLE: 'invented' };
  }
  // Broken: the stream is a file, one ref below the namespace holds no object ID and another names
  // an object that does not exist.
  mkdirSync(join(world.checkout, ...NAMESPACE), { recursive: true });
  writeFileSync(join(world.checkout, ...NAMESPACE, 'operational'), 'not a folder\n');
  const folder = join(world.bare, 'refs', 'temrax', 'observation');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'garbage'), 'not an object id\n');
  writeFileSync(join(folder, 'missing'), `${'5'.repeat(40)}\n`);
  return {};
}

test('claim 7: the gate decides the same with the observer healthy, absent and broken', async (t) => {
  const world = await gateWorld(t);
  const answers = [];
  for (const state of ['absent', 'healthy', 'broken', 'absent'] as const) {
    const extra = observerIn(world, state);
    const host = { ...world.host, environment: { ...world.host.environment, ...extra } };
    const exit = await world.run(world.gateArgs(), host);
    const line = world.last();
    answers.push({
      state,
      exit,
      outcome: line.outcome,
      decision: line.decision.decision,
      digest: line.decision.digest,
      reasons: line.decision.reasons,
    });
  }
  const [first, ...rest] = answers;
  for (const answer of rest)
    assert.deepEqual({ ...answer, state: first!.state }, first, `observer ${answer.state}`);
  assert.equal(world.main(), world.base);
});
