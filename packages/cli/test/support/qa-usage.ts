import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { placesOf } from '../../src/places.ts';
import { PULL } from './gate-world.ts';
import { setup } from './qa-world.ts';
import { gitPath } from './world.ts';
import { countedStock, stock } from './criteria.ts';

/** One byte past the answer limit. The adapter has already reported its usage. */
export const overLimit = 'x'.repeat(131073);

export const sha256 = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

export type QaWorld = Awaited<ReturnType<typeof setup>>;

export const routed = (w: QaWorld, result: string) =>
  w.invoke(
    'route',
    '--operation',
    'review',
    '--role',
    'code-review',
    '--repository',
    w.work,
    '--base',
    w.row.base,
    '--candidate',
    w.row.head,
    '--git',
    gitPath(),
    '--prompt-file',
    w.world.file('route.txt', 'Review the changes.'),
    '--result',
    result,
    '--claude',
    w.stub.executable,
  );

/** A change after `work` on its pull request, delivered and then observed without an option. */
export async function delivered(t: TestContext, work: (w: QaWorld) => Promise<unknown>) {
  const w = await setup(t);
  // The merge base is itself the landed commit of an earlier change.
  w.local('switch', '-qc', 'upstream', w.row.base);
  writeFileSync(join(w.work, 'docs', 'note.md'), 'An earlier change');
  w.local('commit', '-qam', 'An earlier change (#5)');
  w.row.base = w.local('rev-parse', 'HEAD');
  w.local('switch', '-qC', 'feature');
  w.local('cherry-pick', w.row.head);
  const file = join(w.work, 'test', 'a.test.mjs');
  writeFileSync(
    file,
    readFileSync(file, 'utf8') + `test('stock', async (t) => { ${countedStock} });\n`,
  );
  w.local('commit', '-qam', stock);
  w.row.head = w.local('rev-parse', 'HEAD');
  w.row.draft = false;
  const started = Date.now();
  await work(w);
  const worked = (Date.now() - started) / 1000;
  const plans = await w.records();
  assert.ok(plans.length > 0);
  for (const { binding } of plans)
    assert.deepEqual([binding.base, binding.head], [w.row.base, w.row.base]);
  const { line } = await w.invoke('deliver');
  assert.equal(line.outcome, 'merged', JSON.stringify(line));
  w.local('update-ref', 'refs/remotes/origin/main', w.row.head);
  const places = placesOf(w.world.home);
  async function observe() {
    const { exit, line } = await w.invoke('observe');
    assert.equal(exit, 0, JSON.stringify(line));
    const [project] = readdirSync(join(places.state, 'observation'));
    const file = resolve(places.state, 'observation', project!, line.reportJson);
    const report: ObservationReport = JSON.parse(readFileSync(file, 'utf8'));
    const [earlier, change] = ['5', String(PULL)].map((id) =>
      report.deliveries.find((item) => item.delivery === id),
    );
    assert.equal(report.deliveries.length, 2);
    // Whatever landed at the merge base has nothing to do with the plan.
    assert.equal(earlier?.cost.valued, 0);
    assert.equal(earlier?.process.roles, null);
    const sentence = w.world.output.stderr.trimEnd().split('\n').at(-1);
    return { line, report, sentence, change: change! };
  }
  return { w, plans, observe, worked, results: places.routerResults };
}
