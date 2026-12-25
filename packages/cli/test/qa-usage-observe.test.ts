import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { delivered, overLimit, sha256 } from './support/qa-usage.ts';
import { answer } from './support/qa-world.ts';
import { MODEL } from './support/world.ts';

test(
  'observe counts a review and each QA run once at their own change, with role, model, effort and time',
  compiledToyOptions(),
  async (t) => {
    const { w, plans, observe, results, worked } = await delivered(t, async (w) => {
      // A blocked run has been paid for, too.
      w.respond(overLimit);
      assert.notEqual((await w.invoke('qa')).exit, 0);
      w.respond(answer);
      await w.finish();
      await w.review('Review the change for correctness.');
      // Observed before the landing, the plans wait for it. They are neither lost nor doubled.
      w.local('update-ref', 'refs/remotes/origin/main', w.row.base);
      const { exit, line } = await w.invoke('observe');
      assert.deepEqual([exit, line.routerJobRecordsAwaiting], [0, 3]);
    });
    assert.deepEqual(
      plans.map(({ state, binding }) => [state, binding.assignment.round]),
      [
        ['finished', 2],
        ['blocked', 1],
      ],
    );
    const jobs = readdirSync(results);
    assert.equal(jobs.length, 3);
    const seconds = { qa: 0, review: 0 };
    for (const job of jobs) {
      const { timing } = JSON.parse(readFileSync(join(results, job, 'job-record.json'), 'utf8'));
      const operation = plans.some((plan) => plan.job.id === job) ? 'qa' : 'review';
      seconds[operation] += (Date.parse(timing.endedAt) - Date.parse(timing.startedAt)) / 1000;
    }
    // Another plan of this project. No stored record names its result, so nothing places it.
    const other = JSON.parse(readFileSync(join(results, plans[0]!.job.id, 'result.json'), 'utf8'));
    other.job = '00000000-0000-4000-8000-000000000000';
    const foreign = join(results, 'other', 'result.json');
    mkdirSync(join(results, 'other'));
    writeFileSync(foreign, JSON.stringify(other));
    const kept = readFileSync(join(results, plans[0]!.job.id, 'job-record.json'), 'utf8');
    const record = kept.replace(plans[0]!.job.result, sha256(foreign));
    writeFileSync(join(results, 'other', 'job-record.json'), record);
    const project = readFileSync(join(results, plans[0]!.job.id, 'project.json'));
    writeFileSync(join(results, 'other', 'project.json'), project);

    const { change, line, report, sentence } = await observe();
    assert.equal(change.state, 'checked');
    assert.deepEqual(change.process.roles, [
      { role: 'code-review', client: 'router', model: MODEL, effort: 'high' },
      { role: 'qa', client: 'router', model: MODEL, effort: 'high' },
    ]);
    assert.equal(change.process.reviewRounds, 1);
    // Each job asks the client twice, for its probe and for the answer. The stand-in uses 100 input
    // and 50 output tokens a call, listed at 0.10 and 0.50 USD per million.
    const listed = (calls: number) => [calls, ((calls * (100 * 0.1 + 50 * 0.5)) / 1e6).toFixed(5)];
    assert.equal(w.stub.calls().filter(({ args }) => args.includes('--model')).length, 6);
    const { qa, review } = change.costByPart;
    assert.deepEqual(
      [qa, review, change.cost].map((cost) => [cost!.valued, Number(cost!.maxUsd).toFixed(5)]),
      [listed(4), listed(2), listed(6)],
    );
    assert.ok(!report.gaps.some(({ id }) => id === 'probe_gate_cost'));
    // Neither the plans nor a review that nothing requires raises what was verified.
    const [figure, unknown] = sentence!.split('; ');
    assert.equal(
      figure,
      'Cost per verified outcome: up to 0.01 USD over 1 change verified by tests (estimate at API list prices',
    );
    assert.equal(unknown, 'the cost of writing 1 change is unknown');

    for (const time of [seconds.qa, seconds.review]) assert.ok(time > 0);
    assert.ok(seconds.qa + seconds.review <= worked);
    assert.equal(change.time.secondsByPhase.qa?.toFixed(3), seconds.qa.toFixed(3));
    const timing = report.timing.deliveries.find(({ delivery }) => delivery === change.delivery);
    assert.deepEqual(timing?.phases.review, {
      seconds: seconds.review,
      covered: 1,
      expected: 1,
      gap: null,
    });
    assert.equal(change.time.openSpans, 0);
    assert.ok(!Object.keys(change.coverage.gapEvents).some((gap) => gap.startsWith('time/')));

    const read = report.run!.sources.filter((source) => source.adapter.startsWith('router-'));
    assert.deepEqual(
      read.map((source) => [source.adapter, source.read]),
      [
        ['router-job-record', 3],
        ['router-result', 3],
      ],
    );
    assert.equal(report.run!.routerResultsAwaitingBinding, 0);
    assert.deepEqual([line.recordsAwaitingBinding, line.routerJobRecordsAwaiting], [0, 0]);
    assert.equal(readFileSync(foreign, 'utf8'), JSON.stringify(other));
    const again = await observe();
    assert.deepEqual([again.line.appended, again.change.cost], [0, change.cost]);
  },
);

test(
  'a QA run refused before its first call keeps a result that says it cost nothing',
  compiledToyOptions(),
  async (t) => {
    const { w, plans, observe, results } = await delivered(t, async (w) => {
      const elsewhere = join(w.world.root, 'client');
      renameSync(w.stub.executable, elsewhere);
      const { exit, line } = await w.invoke('qa');
      assert.equal(exit, 2);
      const { cause, message } = line.results[0];
      assert.match(message, /^Install Claude Code .* looks for it in ~\/\.local\/bin/u);
      assert.deepEqual([cause, message], ['missing_client', message]);
      renameSync(elsewhere, w.stub.executable);
      await w.finish();
    });
    const refused = join(results, plans[1]!.job.id);
    assert.deepEqual(readdirSync(refused).sort(), [
      'job-record.json',
      'project.json',
      'result.json',
    ]);
    assert.equal(sha256(join(refused, 'result.json')), plans[1]!.job.result);
    const { status, cause, attempts } = JSON.parse(
      readFileSync(join(refused, 'result.json'), 'utf8'),
    );
    assert.deepEqual([status, cause, attempts], ['blocked', 'missing_client', []]);

    // Without it the cost of that run stays open. With it the change has the cost of the other run.
    const elsewhere = join(w.world.root, 'refused');
    renameSync(refused, elsewhere);
    const open = (await observe()).change.costByPart.qa!;
    assert.deepEqual(open.gaps, { missing_usage: 1 });
    renameSync(elsewhere, refused);
    const known = (await observe()).change.costByPart.qa!;
    assert.deepEqual([known.state, known.gaps], ['known', {}]);
    assert.equal(known.maxUsd, open.maxUsd);
  },
);

test(
  'a QA run without a kept result still shows its role, and its cost is unknown until the result is there',
  compiledToyOptions(),
  async (t) => {
    const { w, observe, results } = await delivered(t, (w) => w.finish());
    const elsewhere = join(w.world.root, 'elsewhere');
    renameSync(results, elsewhere);
    const { change } = await observe();
    assert.deepEqual(change.process.roles, [
      { role: 'qa', client: null, model: MODEL, effort: 'high' },
    ]);
    const { state, minUsd, maxUsd, gaps } = change.costByPart.qa!;
    assert.deepEqual([state, minUsd, maxUsd], ['unknown', null, null]);
    assert.deepEqual(gaps, { missing_usage: 1 });

    renameSync(elsewhere, results);
    const { qa } = (await observe()).change.costByPart;
    // Its probe and its plan, 0.000035 USD each.
    assert.deepEqual([qa!.valued, Number(qa!.maxUsd).toFixed(5), qa!.gaps], [2, '0.00007', {}]);
  },
);
