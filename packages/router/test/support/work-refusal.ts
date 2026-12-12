// The admission table in docs/design/work-path.md, with one fact changed per case.
// The receiver counts starts independently of any result the router might report.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { runWorkTurn } from '../../src/work/turn.ts';
import { workFixture, type WorkFixture } from './work.ts';

type Change = (fixture: WorkFixture) => void;
export type Refusal = readonly [fact: string, code: string, change: Change];

export async function checkRefusal(t: TestContext, [, code, change]: Refusal) {
  const refused = workFixture(t);
  change(refused);
  await assert.rejects(runWorkTurn(refused.request()), { code });
  assert.equal(refused.starts, 0);
  const allowed = workFixture(t);
  await runWorkTurn(allowed.request());
  assert.equal(allowed.starts, 1);
}
