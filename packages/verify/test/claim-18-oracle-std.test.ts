// Counter-test of claim 18 (see support/claim-18-oracle.ts for the oracle table and the bench):
// the std plan, row by row.
import test from 'node:test';
import { assertRow, bench, execute, rowsOf } from './support/claim-18-oracle.ts';

test('executePlan over the std plan', async (t) => {
  const b = await bench(t, 'std');
  for (const row of rowsOf('std')) {
    await t.test(row.name, async (s) => {
      await assertRow(b, row, await execute(s, b, row.given));
    });
  }
});
