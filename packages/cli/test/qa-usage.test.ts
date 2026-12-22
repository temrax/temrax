import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { PULL } from './support/gate-world.ts';
import { gitPath, MODEL } from './support/world.ts';
import { answer, setup } from './support/qa-world.ts';

for (const policy of ['warn', 'default', 'stop'] as const)
  test(
    'QA on API billing with a budget below the call cost and ' + policy + ' policy',
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, ['src/'], policy);
      const before = w.world.lines.length;
      const { exit, line } = await w.invoke('qa');
      assert.equal(w.world.lines.length, before + 1);
      assert.equal(w.calls().length, 1, JSON.stringify(line));
      const args = w.calls()[0]!.args;
      const [record] = await w.records();
      if (policy === 'warn') {
        assert.equal(exit, 0);
        assert.ok(!args.includes('--max-budget-usd'));
        assert.equal(record?.state, 'finished');
        // The stub uses 100 input at 0.10 and 50 output at 0.50 USD per million.
        assert.deepEqual(line.warnings, [
          { code: 'budget_exceeded', budgetUsd: 0.00001, spentUsd: 0.000035 },
        ]);
      } else {
        assert.notEqual(exit, 0);
        assert.ok(args.includes('--max-budget-usd'));
        assert.equal(line.results[0].cause, 'budget_exceeded');
        assert.equal(record?.state, 'blocked');
        assert.equal(line.warnings, undefined);
        await w.judge('result_blocked');
      }
    },
  );

for (const blocked of [false, true])
  test(
    'QA, review and route report paid usage once for a ' +
      (blocked ? 'blocked' : 'finished') +
      ' job',
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, ['src/'], 'warn');
      const expected = [{ code: 'budget_exceeded', budgetUsd: 0.00001, spentUsd: 0.000035 }];
      // One byte past the answer limit. The adapter has already reported its usage.
      const response = blocked ? 'x'.repeat(131073) : 'VERDICT: APPROVE';
      const cause = blocked ? 'answer_limit_exceeded' : undefined;
      let before = w.world.lines.length;
      function check(out: { exit: number; line: { warnings?: unknown } }) {
        assert.equal(w.world.lines.length, ++before);
        if (blocked) assert.notEqual(out.exit, 0);
        else assert.equal(out.exit, 0);
        assert.deepEqual(out.line.warnings, expected);
      }
      w.stub.behave({ billing: 'api', answer: blocked ? response : answer });
      const qa = await w.invoke('qa');
      check(qa);
      assert.equal(qa.line.results[0].cause, cause);
      assert.equal(qa.line.results[0].warnings, undefined);
      const [record] = await w.records();
      assert.equal(record?.state, blocked ? 'blocked' : 'finished');
      assert.ok(record && !('warnings' in record));
      // A blocked run has cost something, too. Its record names the kept result by its digest.
      const { routerResults } = placesOf(w.world.home);
      const [kept, ...others] = readdirSync(routerResults);
      assert.deepEqual([kept, others], [record.job.id, []]);
      const bytes = readFileSync(join(routerResults, kept!, 'result.json'));
      assert.equal(createHash('sha256').update(bytes).digest('hex'), record.job.result);
      assert.ok(JSON.parse(bytes.toString()).attempts[0].usage.outputTokens > 0);

      const review = await w.reviewCall('Review the change for correctness.', response);
      check(review);
      assert.equal(review.line.cause, cause);
      assert.equal(
        JSON.parse(readFileSync(join(w.world.root, 'result.json'), 'utf8')).warnings,
        undefined,
      );
      const result = join(w.world.root, 'route-result.json');
      const { exit, line } = await w.invoke(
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

      check({ exit, line });
      assert.equal(line.cause, cause);
      assert.equal(JSON.parse(readFileSync(result, 'utf8')).warnings, undefined);
    },
  );

/** A change with QA, delivered and then observed without an option. */
async function delivered(t: TestContext, plans: number) {
  const w = await setup(t);
  // The merge base is itself the landed commit of an earlier change.
  w.local('switch', '-qc', 'upstream', w.row.base);
  writeFileSync(join(w.work, 'docs', 'note.md'), 'An earlier change');
  w.local('commit', '-qam', 'An earlier change (#5)');
  w.row.base = w.local('rev-parse', 'HEAD');
  w.local('switch', '-qC', 'feature');
  w.local('cherry-pick', w.row.head);
  w.row.head = w.local('rev-parse', 'HEAD');
  w.row.draft = false;
  for (let plan = 0; plan < plans; plan++) await w.finish();
  assert.deepEqual(
    (await w.records()).map(({ binding }) => binding.head),
    Array(plans).fill(w.row.base),
  );
  const { line } = await w.invoke('deliver');
  assert.equal(line.outcome, 'merged', JSON.stringify(line));
  w.local('update-ref', 'refs/remotes/origin/main', w.row.head);
  const places = placesOf(w.world.home);
  async function observe() {
    const { exit, line } = await w.invoke('observe');
    assert.equal(exit, 0, JSON.stringify(line));
    const [project] = readdirSync(join(places.state, 'observation'));
    const file = join(places.state, 'observation', project!, line.reportJson);
    const report: ObservationReport = JSON.parse(readFileSync(file, 'utf8'));
    const [earlier, change] = ['5', String(PULL)].map((id) =>
      report.deliveries.find((item) => item.delivery === id),
    );
    assert.equal(report.deliveries.length, 2);
    // Whatever landed at the merge base has nothing to do with the plan.
    assert.equal(earlier?.cost.valued, 0);
    assert.equal(earlier?.process.roles, null);
    return { line, report, change: change! };
  }
  return { observe, results: places.routerResults };
}

test(
  'observe counts each QA run once at its own change, with role, model, effort and time',
  compiledToyOptions(),
  async (t) => {
    const { observe, results } = await delivered(t, 2);
    const jobs = readdirSync(results);
    assert.equal(jobs.length, 2);
    const times = jobs.map((job) => {
      const { timing } = JSON.parse(readFileSync(join(results, job, 'job-record.json'), 'utf8'));
      return (Date.parse(timing.endedAt) - Date.parse(timing.startedAt)) / 1000;
    });
    // The user's projects share this folder. No record of this repository names the other result.
    const other = JSON.parse(readFileSync(join(results, jobs[0]!, 'result.json'), 'utf8'));
    other.job = '00000000-0000-4000-8000-000000000000';
    mkdirSync(join(results, 'other'));
    writeFileSync(join(results, 'other', 'result.json'), JSON.stringify(other));

    const { change, line, report } = await observe();
    assert.deepEqual(change.process.roles, [
      { role: 'qa', client: 'router', model: MODEL, effort: 'high' },
    ]);
    // Each run asks the client twice, for its probe and for the plan. The stand-in uses 100 input
    // and 50 output tokens a call, listed at 0.10 and 0.50 USD per million.
    const listed = (4 * (100 * 0.1 + 50 * 0.5)) / 1e6;
    const { valued, maxUsd } = change.costByPart.qa!;
    assert.deepEqual([valued, Number(maxUsd).toFixed(5)], [4, listed.toFixed(5)]);
    assert.deepEqual(change.cost, change.costByPart.qa);
    assert.equal(change.time.secondsByPhase.qa?.toFixed(3), (times[0]! + times[1]!).toFixed(3));
    const read = report.run!.sources.find((source) => source.adapter === 'router-result');
    assert.equal(read?.read, 2);
    assert.equal(line.recordsAwaitingBinding, 0);
    assert.equal((await observe()).line.appended, 0);
  },
);

test(
  'a QA run without a kept result still shows its role, and its cost is unknown',
  compiledToyOptions(),
  async (t) => {
    const { observe, results } = await delivered(t, 1);
    rmSync(results, { recursive: true });
    const { change } = await observe();
    assert.deepEqual(change.process.roles, [
      { role: 'qa', client: null, model: MODEL, effort: 'high' },
    ]);
    const { state, minUsd, maxUsd } = change.costByPart.qa!;
    assert.deepEqual([state, minUsd, maxUsd], ['unknown', null, null]);
  },
);
