// Counter-test of claim 18 (see support/claim-18-oracle.ts for the oracle table and the bench):
// every other plan, and a tool the profile does not resolve.
import test from 'node:test';
import {
  assertRow,
  bench,
  execute,
  noCompilerTools,
  plans,
  rowsOf,
  type PlanName,
} from './support/claim-18-oracle.ts';

// The std plan is in claim-18-oracle-std.test.ts.
for (const plan of Object.keys(plans) as PlanName[]) {
  if (plan === 'std' || rowsOf(plan).length === 0) continue;
  test(`executePlan over the ${plan} plan`, async (t) => {
    const b = await bench(t, plan);
    for (const row of rowsOf(plan)) {
      await t.test(row.name, async (s) => {
        await assertRow(b, row, await execute(s, b, row.given));
      });
    }
  });
}

test('executePlan with a tool the profile does not resolve', async (t) => {
  const b = await bench(t, 'std', { tools: noCompilerTools });
  for (const row of rowsOf('std', true)) {
    await t.test(row.name, async (s) => {
      await assertRow(b, row, await execute(s, b, row.given));
    });
  }
});
