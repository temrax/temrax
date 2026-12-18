// Row M7.7a: judgeGate's decision on a fixed world is byte-equal to the decision recorded before
// the composition's reading step was shared with the preliminary judgement. The fixture
// (`fixtures/judge-gate-decision.json`) keeps that decision with updated digests for the reviews that now include ui/screen.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalGovernanceText } from '@temrax/schema/governance';
import { judgeGate } from '../src/index.ts';
import { fixedWorld } from './support/fixed-world.ts';

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'judge-gate-decision.json'), 'utf8'),
) as { readonly text: string; readonly digest: string };

test('judgeGate decides the fixed world exactly as before the shared reading step', async (t) => {
  const world = await fixedWorld();
  t.after(world.remove);
  const answer = await judgeGate(world.input);
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  if (answer.status !== 'decided') return;
  assert.equal(canonicalGovernanceText(answer.decision), fixture.text);
  assert.equal(answer.digest, fixture.digest);
  assert.equal(answer.repeated, false);
  assert.equal(answer.current, true);
});
