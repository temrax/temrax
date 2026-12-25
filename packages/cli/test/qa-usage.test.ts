import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { NAME, PULL } from './support/gate-world.ts';
import { gitPath, MODEL } from './support/world.ts';
import { answer, setup } from './support/qa-world.ts';

/** One byte past the answer limit. The adapter has already reported its usage. */
const overLimit = 'x'.repeat(131073);
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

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

type QaWorld = Awaited<ReturnType<typeof setup>>;

const routed = (w: QaWorld, result: string) =>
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

for (const blocked of [false, true])
  test(
    'QA, review and route report paid usage once for a ' +
      (blocked ? 'blocked' : 'finished') +
      ' job',
    compiledToyOptions(),
    async (t) => {
      const w = await setup(t, false, 2, ['src/'], 'warn');
      const expected = [{ code: 'budget_exceeded', budgetUsd: 0.00001, spentUsd: 0.000035 }];
      const response = blocked ? overLimit : 'VERDICT: APPROVE';
      const cause = blocked ? 'answer_limit_exceeded' : undefined;
      let before = w.world.lines.length;
      function check(out: { exit: number; line: { warnings?: unknown } }) {
        assert.equal(w.world.lines.length, ++before);
        if (blocked) assert.notEqual(out.exit, 0);
        else assert.equal(out.exit, 0);
        assert.deepEqual(out.line.warnings, expected);
      }
      // A blocked job has cost something, too. What all projects share holds no answer of a model.
      const { routerResults } = placesOf(w.world.home);
      function checkKept(digest: string) {
        const folder = readdirSync(routerResults)
          .map((job) => join(routerResults, job))
          .find((job) => sha256(join(job, 'result.json')) === digest);
        assert.ok(folder);
        const names = ['job-record.json', 'project.json', 'result.json'];
        assert.deepEqual(readdirSync(folder).sort(), names);
        const [record, project, kept] = names.map((name) =>
          readFileSync(join(folder, name), 'utf8'),
        );
        assert.equal(JSON.parse(project!).name, createHash('sha256').update(NAME).digest('hex'));
        assert.equal(parseRouterJobRecord(record!).result, digest);
        const { status, cause: reason, attempts } = JSON.parse(kept!);
        assert.deepEqual([status, reason], [blocked ? 'blocked' : 'finished', cause]);
        assert.equal(attempts[0].usage.outputTokens, 50);
        // Neither the answer nor the pull request's text that the prompt held.
        for (const text of [record!, project!, kept!]) assert.doesNotMatch(text, /-MARK/u);
        if (process.platform !== 'win32')
          for (const [path, mode] of [
            [routerResults, 0o700],
            [folder, 0o700],
            ...names.map((name) => [join(folder, name), 0o600] as const),
          ] as const)
            assert.equal(statSync(path).mode & 0o777, mode, path);
      }
      w.stub.behave({ billing: 'api', answer: blocked ? response : answer });
      const qa = await w.invoke('qa');
      check(qa);
      assert.equal(qa.line.results[0].cause, cause);
      assert.equal(qa.line.results[0].warnings, undefined);
      const [record] = await w.records();
      assert.equal(record?.state, blocked ? 'blocked' : 'finished');
      assert.ok(record && !('warnings' in record));
      checkKept(record.job.result);

      const review = await w.reviewCall('Review the change for correctness.', response);
      check(review);
      assert.equal(review.line.cause, cause);
      assert.equal(
        JSON.parse(readFileSync(join(w.world.root, 'result.json'), 'utf8')).warnings,
        undefined,
      );
      checkKept(sha256(join(w.world.root, 'result.json')));
      const result = join(w.world.root, 'route-result.json');
      const { exit, line } = await routed(w, result);
      check({ exit, line });
      assert.equal(line.cause, cause);
      assert.equal(JSON.parse(readFileSync(result, 'utf8')).warnings, undefined);
      checkKept(sha256(result));
      assert.equal(readdirSync(routerResults).length, 3);
    },
  );

test(
  'a result that cannot be kept changes nothing else of a QA run, a review or a routed job',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    const { state, routerResults } = placesOf(w.world.home);
    const output = (name: string) => join(w.world.root, name);
    const verdicts = 'refs/temrax/verdicts';
    // Two runs differ in the job id and in the digests that hold it. Everything else is compared.
    function split(text: string, ran?: { id: string; result: string }) {
      const { job, ...result } = JSON.parse(text);
      if (ran)
        assert.deepEqual(ran, { id: job, result: createHash('sha256').update(text).digest('hex') });
      return { job, result };
    }
    /** The three commands: of each its whole answer, its result file and its stored record. */
    async function runs() {
      w.respond(answer);
      const qa = await w.invoke('qa');
      const { warnings: ofQa, ...qaLine } = qa.line;
      const { digest: _plan, ...planned } = qaLine.results[0];
      const { job: planner, ...plan } = (await w.records())[0]!;

      const review = await w.reviewCall('Review the change for correctness.', 'VERDICT: APPROVE');
      const { warnings: ofReview, record, ...reviewLine } = review.line;
      const { digest: _verdict, ...round } = record;
      const name = w.local('ls-tree', '--name-only', verdicts);
      const { job: ran, ...verdict } = JSON.parse(w.local('show', `${verdicts}:${name}`));
      const reviewed = split(readFileSync(output('result.json'), 'utf8'), ran);

      const route = await routed(w, output('route-result.json'));
      const { warnings: ofRoute, job, ...routeLine } = route.line;
      const result = split(readFileSync(output('route-result.json'), 'utf8'));
      assert.equal(result.job, job);
      return {
        jobs: [planner.id, reviewed.job, job],
        warnings: [ofQa, ofReview, ofRoute],
        same: [
          [qa.exit, { ...qaLine, results: [planned] }, plan],
          [review.exit, reviewLine, round, reviewed.result, verdict],
          [route.exit, routeLine, result.result],
        ],
      };
    }
    const kept = await runs();
    assert.deepEqual(kept.warnings, [undefined, undefined, undefined]);
    for (const ref of [verdicts, 'refs/temrax/results']) w.local('update-ref', '-d', ref);
    for (const name of ['result.json', 'job-record.json', 'route-result.json'])
      rmSync(output(name));
    rmSync(join(state, 'router'), { recursive: true });
    writeFileSync(join(state, 'router'), 'A file in place of the folder');

    const { jobs, warnings, same } = await runs();
    assert.deepEqual(same, kept.same);
    assert.deepEqual(
      warnings,
      jobs.map((job) => [{ code: 'result_not_kept', folder: join(routerResults, job) }]),
    );
  },
);

/** A change after `work` on its pull request, delivered and then observed without an option. */
async function delivered(t: TestContext, work: (w: QaWorld) => Promise<unknown>) {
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
    const file = join(places.state, 'observation', project!, line.reportJson);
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

test('a QA role without a model says where to give it one', compiledToyOptions(), async (t) => {
  const w = await setup(t, false, 2, ['src/'], undefined, undefined, false, false, undefined, true);
  const { exit, line } = await w.invoke('qa');
  assert.equal(exit, 2);
  const { cause, message } = line.results[0];
  assert.equal(cause, 'role_unassigned');
  assert.match(message, /^Assign "qa" a model of the provider "anthropic" under "router"/u);
  assert.deepEqual(w.stub.calls(), []);
});

test(
  'a QA run that breaks off keeps no result that would say it cost nothing',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    const occupied = () => {
      throw new TypeError('a text that nobody checked in /invented/place');
    };
    const { exit, line } = await w.invokeOn(
      { nativeSlot: { occupied, now: Date.now, sleep: async () => {} } },
      'qa',
    );
    assert.equal(exit, 2);
    const { cause, message } = line.results[0];
    // A text that nobody checked for keys and folders is not shown.
    assert.deepEqual(
      [cause, message],
      ['qa_failed', 'Unexpected failure (TypeError). Run temrax doctor to check the installation.'],
    );
    const [record] = await w.records();
    const seen = JSON.stringify([line, record, w.world.output]);
    for (const part of ['nobody checked', 'invented/place']) assert.ok(!seen.includes(part), seen);
    const kept = join(w.world.home, '.temrax', 'state', 'router', 'results', record!.job.id);
    assert.equal(existsSync(kept), false);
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
