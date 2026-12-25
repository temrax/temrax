// Kept results, missing results, review obstacles and unknown cost explanations in `temrax observe`.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { AmountView, ObservationReport } from '@temrax/observer';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { decisionText, project, put, reviewed, sha256, typed } from './support/observe-outcome.ts';
import { SESSION_CANARY } from './support/observed.ts';
import {
  API_MODEL,
  git as gitIn,
  NAME as REVIEWED_IN,
  onPlatform,
  PULL as REVIEWED,
} from './support/review-platform.ts';
import { store } from './support/timing-pull.ts';

test('a QA record without a kept result adds its role to the change and leaves its cost open', async (t) => {
  const { repository, subject, collected } = await reviewed(t);
  const [before] = (await collected()).report.deliveries;
  assert.equal(before!.coverage.complete, true);
  const { base } = subject;
  const plan = fixtureObject('role-result-v1.json');
  Object.assign(plan.binding, { repository: REVIEWED_IN, pullRequest: REVIEWED, base, head: base });
  store(repository, 'results', [JSON.stringify(plan)]);
  const { report, sentence } = await collected();
  const [change, ...others] = report.deliveries;
  assert.deepEqual(others, []);
  const { model, effort } = plan.profile.used;
  assert.deepEqual(change!.process.roles, [
    ...before!.process.roles!,
    { role: plan.binding.assignment.role, client: null, model, effort },
  ]);
  const amounts = ({ valued, minUsd, maxUsd }: AmountView) => [valued, minUsd, maxUsd];
  assert.deepEqual(amounts(change!.cost), amounts(before!.cost));
  const { qa } = change!.costByPart;
  assert.deepEqual([qa!.state, ...amounts(qa!)], ['unknown', 0, null, null]);
  for (const cost of [qa!, change!.cost]) assert.deepEqual(cost.gaps, { missing_usage: 1 });
  assert.equal(change!.coverage.complete, false);
  assert.equal(report.figures.costPerCheckedDelivery.state, 'partial');
  assert.ok(sentence?.endsWith('; part of the usage has no known price or no token counts)'));
});

test('the cost of a review is open while its result is missing, and known once it is there', async (t) => {
  const { p, repository, own } = await reviewed(t);
  const elsewhere = join(p.world.root, 'elsewhere');
  const { state } = placesOf(p.world.home);
  async function review() {
    const { line } = await typed(t, p.world, repository);
    const [project] = readdirSync(join(state, 'observation'));
    const file = join(state, 'observation', project!, line.reportJson);
    const [change] = (JSON.parse(readFileSync(file, 'utf8')) as ObservationReport).deliveries;
    const { valued, gaps } = change!.costByPart.review!;
    return [valued, gaps, change!.coverage.complete];
  }
  renameSync(own, elsewhere);
  assert.deepEqual(await review(), [0, { missing_usage: 1 }, false]);
  renameSync(elsewhere, own);
  assert.deepEqual(await review(), [1, {}, true]);
});

test('an earlier decision that blocked another head leaves the review at its change', async (t) => {
  const { p, repository, subject, collected } = await reviewed(t);
  const { report } = await collected();
  const head = p.commitOn(subject.base, { 'example.ts': 'The first attempt' });
  const tree = gitIn(repository, ['rev-parse', `${head}^{tree}`]);
  store(repository, 'decisions', [
    decisionText('red', { ...subject, head, tree }),
    decisionText('tests + review', subject),
  ]);
  const { deliveries } = (await collected()).report;
  assert.deepEqual(deliveries[0]?.process.roles, [
    { role: 'code-review', client: 'router', model: API_MODEL, effort: 'high' },
  ]);
  assert.deepEqual(deliveries, report.deliveries);
});

test('records that disagree about the role of one result leave one run with an open role', async (t) => {
  const { p, repository, collected } = await reviewed(t);
  const [verdict] = p.verdicts();
  const other = structuredClone(verdict!);
  Object.assign(other.binding.assignment, { role: 'second-look' });
  store(repository, 'verdicts', [JSON.stringify(verdict), JSON.stringify(other)]);
  const { report, counts } = await collected();
  assert.deepEqual(report.deliveries[0]?.process.roles, [
    { role: null, client: 'router', model: API_MODEL, effort: 'high' },
  ]);
  assert.deepEqual(counts, [1, 0, 1]);
});

for (const [obstacle, ...place] of [
  ['file', 'router'],
  ['link', 'router'],
  ['link', 'router', 'results'],
])
  test(`a ${obstacle} at ${place.join('/')} keeps no copy and changes nothing else of a review`, async (t) => {
    const p = onPlatform(t);
    const { state, routerResults } = placesOf(p.world.home);
    /** The whole answer of a review, its result and its stored verdict. */
    async function review(host = p.host) {
      const exit = await run(p.args('run'), host);
      const { result: file, record, warnings, ...line } = p.last();
      const text = readFileSync(file, 'utf8');
      const { job, ...result } = JSON.parse(text);
      const [{ job: ran, ...verdict }] = p.verdicts() as [ReturnType<typeof p.verdicts>[number]];
      // Two runs differ in the job id, in the two digests that hold it, and in the test's own name
      // of the result file. Everything else is compared.
      assert.deepEqual(ran, { id: job, result: sha256(text) });
      const { digest: _digest, ...round } = record;
      return { job, warnings, same: { exit, line, round, result, verdict } };
    }
    const kept = await review();
    assert.equal(kept.warnings, undefined);
    const again = () => {
      gitIn(p.world.repository, ['update-ref', '-d', 'refs/temrax/verdicts']);
      rmSync(kept.same.line.probeRecord);
    };
    again();
    // Called by a client session it is the same review, and leaves one mark for the reviewed commit.
    const { sessionMarks } = placesOf(p.world.home);
    assert.ok(!existsSync(sessionMarks));
    const caller = { CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
    const called = { ...p.host, environment: { ...p.host.environment, ...caller } };
    assert.deepEqual((await review(called)).same, kept.same);
    const [mark, ...marks] = readdirSync(sessionMarks);
    assert.deepEqual(marks, []);
    const { head } = JSON.parse(readFileSync(join(sessionMarks, mark!), 'utf8'));
    assert.equal(head, gitIn(p.world.repository, ['rev-parse', 'HEAD']));
    again();
    rmSync(join(state, 'router'), { recursive: true });
    const outside = join(p.world.root, 'outside');
    mkdirSync(outside);
    const at = join(state, ...place);
    mkdirSync(dirname(at), { recursive: true });
    if (obstacle === 'link') symlinkSync(outside, at, 'junction');
    else writeFileSync(at, 'A file in place of the folder');
    // The store of the marks is broken as well.
    rmSync(sessionMarks, { recursive: true });
    put(sessionMarks, 'A file in place of the folder');
    const { job, warnings, same } = await review(called);
    assert.deepEqual(same, kept.same);
    assert.deepEqual(warnings, [{ code: 'result_not_kept', folder: join(routerResults, job) }]);
    assert.deepEqual(readdirSync(outside), []);
  });

test('an unknown cost is named with its reason, never 0', async (t) => {
  for (const [gate, reason] of [
    [
      'tests',
      'No session of Claude Code, Codex or Antigravity on this computer belongs to the verified change.',
    ],
    ['red', 'This computer holds no proof that everything the project requires was green'],
  ] as const) {
    const { world, repository } = project(t, gate, false);
    const { exit, sentence } = await typed(t, world, repository);
    assert.equal(exit, EXIT.passed);
    assert.ok(sentence?.startsWith(`Cost per verified outcome: unknown. ${reason}`), sentence);
  }
});
