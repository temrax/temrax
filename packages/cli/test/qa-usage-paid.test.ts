import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { NAME } from './support/gate-world.ts';
import { overLimit, routed, sha256 } from './support/qa-usage.ts';
import { answer, setup } from './support/qa-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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
