// Counter-test of claim 18 (see support/claim-18-oracle.ts for the oracle table and the bench):
// an unqualified runner and the start refusals.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stepIdentity } from '@temrax/schema/verify';
import { admitPlan } from '../src/index.ts';
import {
  allTools,
  assertNothingStarted,
  assertRow,
  bench,
  drafts,
  execute,
  obligationsOf,
  qualified,
  refusals,
  rows,
  toyEnvironment,
  type ExecutionInput,
} from './support/claim-18-oracle.ts';
import { temporaryFolder } from './support/world.ts';

test('claim 18: an unqualified runner keeps the plan, which then runs green', async (t) => {
  const b = await bench(t, 'std');
  const before = structuredClone(b.admission);
  const row = rows.find((r) => r.name === 'claim 18: runner_unqualified')!;
  await assertRow(b, row, await execute(t, b, row.given));
  assert.deepEqual(b.admission, before, 'the admission is unchanged');
  const again = await admitPlan(b.world.admission());
  assert.deepEqual(again, before, 'the same plan is admitted again');
  await assertRow(b, rows[0]!, await execute(t, b));
});

test('start refusals start nothing, journal included', async (t) => {
  const b = await bench(t, 'std');
  const base = obligationsOf(b);
  const other = temporaryFolder(t, 'other-tool');
  const otherExecutable = join(other, 'toy-tool.exe');
  writeFileSync(otherExecutable, 'not the profiled tool\n');
  const extraStep = { id: stepIdentity(drafts.risky), ...drafts.risky };
  for (const refusal of refusals) {
    await t.test(refusal.name, async (s) => {
      let override: Partial<ExecutionInput> = {};
      let journalRoot: string | undefined;
      switch (refusal.mutation) {
        case 'missing':
          override = { obligations: base.slice(1) };
          break;
        case 'duplicate':
          override = { obligations: [...base, base[0]!] };
          break;
        case 'extra':
          override = {
            obligations: [...base, { step: extraStep, qualification: qualified, report: null }],
          };
          break;
        case 'changed':
          override = {
            obligations: base.map((o, i) =>
              i === 0
                ? { ...o, step: { ...o.step, command: { ...o.step.command, args: ['--changed'] } } }
                : o,
            ),
          };
          break;
        case 'environment':
          override = { environment: { ...toyEnvironment, TOY_EXTRA: 'x' } };
          break;
        case 'tool':
          override = {
            tools: new Map([...allTools, ['node', { executable: otherExecutable, args: [] }]]),
          };
          break;
        case 'journal_in_ignored_folder':
          journalRoot = join(b.world.toy.repository, 'toy-build-output', 'journals');
          mkdirSync(journalRoot, { recursive: true });
          override = { journal: journalRoot };
          break;
        case 'journal_at_root':
          journalRoot = b.world.toy.repository;
          override = { journal: journalRoot };
          break;
      }
      const execution = await execute(s, b, {}, override);
      assert.deepEqual(execution.result, { outcome: 'refused', reason: refusal.reason });
      assertNothingStarted(execution, journalRoot);
    });
  }
  await t.test('twin: exactly the admitted obligations start', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b, {}, { obligations: base }));
  });
  // OPEN READING: "exactly the admitted steps (each once and unchanged)" says nothing of order.
  await t.test('twin: the admitted obligations in another order start', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b, {}, { obligations: [...base].reverse() }));
  });
});

test('start refusal: an empty environment never gives the profile', async (t) => {
  const b = await bench(t, 'std', { environment: {} });
  const execution = await execute(t, b);
  assert.deepEqual(execution.result, { outcome: 'refused', reason: 'profile_mismatch' });
  assertNothingStarted(execution);
});

test('start refusal: the checkout no longer holds the bound tree', async (t) => {
  const b = await bench(t, 'std');
  const file = join(b.world.toy.repository, 'docs', 'toy.md');
  const original = readFileSync(file);
  await t.test('a tracked file changed', async (s) => {
    writeFileSync(file, Buffer.concat([original, Buffer.from('Changed.\n')]));
    const execution = await execute(s, b);
    writeFileSync(file, original);
    assert.deepEqual(execution.result, { outcome: 'refused', reason: 'tree_changed' });
    assertNothingStarted(execution);
  });
  await t.test('twin: the bound tree restored starts', async (s) => {
    await assertRow(b, rows[0]!, await execute(s, b));
  });
  await t.test('the head moved', async (s) => {
    b.world.toy.commit({ 'docs/later.md': 'Later.\n' }, 'Toy later');
    const execution = await execute(s, b);
    assert.deepEqual(execution.result, { outcome: 'refused', reason: 'tree_changed' });
    assertNothingStarted(execution);
  });
});
