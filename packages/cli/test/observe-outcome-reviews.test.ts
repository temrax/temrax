import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AmountView, ObservationReport } from '@temrax/observer';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { SESSION_CANARY } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import {
  API_MODEL,
  git as gitIn,
  NAME as REVIEWED_IN,
  onPlatform,
  PULL as REVIEWED,
} from './support/review-platform.ts';
import { store } from './support/timing-pull.ts';
import { decisionText, digest, put, sha256, typed, storeProof } from './support/observe-outcome.ts';

const GITHUB = 'https://github.com/';

/**
 * One reviewed pull request whose own commit is on the main line, with its stored decision. With `moved` the
 * project came from another place, where another pull request had the same number.
 */
async function reviewed(
  t: TestContext,
  origin: string | null = `${GITHUB}${REVIEWED_IN}.git`,
  moved = false,
) {
  const p = onPlatform(t);
  const { repository } = p.world;
  if (moved) {
    const topic = p.commitOn(p.tip, { 'topic.txt': 'Topic' });
    const title = `Merge pull request #${REVIEWED} from somebody/topic`;
    const author = ['-c', 'user.name=Somebody', '-c', 'user.email=somebody@example.invalid'];
    const parents = ['-p', p.tip, '-p', topic];
    p.tip = gitIn(repository, [
      ...[...author, 'commit-tree', `${topic}^{tree}`, ...parents, '-m', title],
    ]);
    p.head = p.commitOn(p.tip, { 'example.ts': 'export const moved = true;\n' });
  }
  const { tip: base, head } = p;
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  const line = p.last();
  const tree = gitIn(repository, ['rev-parse', `${head}^{tree}`]);
  const subject = { repository: REVIEWED_IN, pullRequest: REVIEWED, base, head, tree };
  function land(clone: string) {
    store(clone, 'decisions', [decisionText('tests + review', subject)]);
    storeProof(clone, subject, true);
    gitIn(clone, ['update-ref', 'refs/remotes/origin/main', head]);
  }
  land(repository);
  if (origin !== null) gitIn(repository, ['remote', 'add', 'origin', origin]);
  /** Another clone on this computer, with the same commits and its own landing. */
  function cloneTo(name: string, address: string | null) {
    const clone = join(p.world.root, name);
    gitIn(p.world.root, ['clone', '--quiet', repository, clone]);
    if (address !== null) gitIn(clone, ['remote', 'set-url', 'origin', address]);
    land(clone);
    return clone;
  }
  const root = join(p.world.root, 'observations');
  mkdirSync(root);
  /** What a new store of its own shows, collected with `options`. */
  async function collected(options: readonly string[] = [], clone = repository) {
    const store = mkdtempSync(join(root, 'store-'));
    const answer = await typed(t, p.world, clone, {}, ['--root', store, ...options]);
    assert.equal(answer.exit, EXIT.passed, JSON.stringify(answer.line));
    const text = readFileSync(answer.line.reportJson, 'utf8');
    const report: ObservationReport = JSON.parse(text);
    const [router] = report.run!.sources.filter(({ adapter }) => adapter === 'router-result');
    /** Router results read, those waited for, and the usages with an amount at the change. */
    const counts = [
      router?.read ?? 0,
      report.run!.routerResultsAwaitingBinding,
      report.deliveries.reduce((sum, { cost }) => sum + cost.valued, 0),
    ];
    return { ...answer, report, counts };
  }
  const own = placesOf(p.world.home).routerResults;
  return { p, line, repository, subject, collected, cloneTo, own };
}

/** Another project of this user. Its identity has nothing in common with this one. */
const STRANGER = { schemaVersion: 1, name: digest('1'), folder: digest('2') };

/** Puts a changed copy of a kept job beside it, as another run would keep its own. */
function keepAnother(own: string, kept: string, candidate: string | null, project: object) {
  const job = randomUUID();
  const read = (name: string) => JSON.parse(readFileSync(join(own, kept, name), 'utf8'));
  const result = { ...read('result.json'), job };
  if (candidate !== null) result.binding.candidate = candidate;
  const text = JSON.stringify(result);
  const record = read('job-record.json');
  Object.assign(record.record, { job, result: sha256(text) });
  put(join(own, job, 'result.json'), text);
  put(join(own, job, 'job-record.json'), JSON.stringify(record));
  put(join(own, job, 'project.json'), JSON.stringify(project));
}

test('the cost of a review counts without an option, once, and never for another project', async (t) => {
  const { p, line, repository, own } = await reviewed(t);
  assert.equal(line.warnings, undefined);
  const [job, ...more] = readdirSync(own);
  assert.deepEqual(more, []);
  const kept = readFileSync(join(own, job!, 'result.json'), 'utf8');
  assert.equal(kept, readFileSync(line.result, 'utf8'));
  const { timing } = JSON.parse(readFileSync(join(own, job!, 'job-record.json'), 'utf8'));
  // The user's projects share this folder. Another one can hold the very same commit, and this
  // repository does not know every commit that was reviewed for it.
  keepAnother(own, job!, null, STRANGER);
  const project = JSON.parse(readFileSync(join(own, job!, 'project.json'), 'utf8'));
  keepAnother(own, job!, 'e'.repeat(40), project);

  const first = await typed(t, p.world, repository);
  assert.equal(first.exit, EXIT.passed);
  const [place] = readdirSync(join(placesOf(p.world.home).state, 'observation'));
  const store = join(placesOf(p.world.home).state, 'observation', place!);
  const reportOf = (line: { reportJson: string }): ObservationReport =>
    JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const report = reportOf(first.line);
  // The stand-in used 1,000 input and 200 output tokens, listed at 2 and 10 USD per million.
  assert.equal(p.api.requests, 1);
  const listed = (1000 * 2 + 200 * 10) / 1e6;
  const [delivery, ...others] = report.deliveries;
  assert.deepEqual([delivery?.delivery, others], [String(REVIEWED), []]);
  assert.deepEqual(delivery?.process.roles, [
    { role: 'code-review', client: 'router', model: API_MODEL, effort: 'high' },
  ]);
  const seconds = (Date.parse(timing.endedAt) - Date.parse(timing.startedAt)) / 1000;
  assert.deepEqual(report.timing.totals.review, { seconds, covered: 1, expected: 1, gap: null });
  assert.ok(!report.gaps.some((gap) => gap.adapter === 'role-result'), 'no QA store is a gap');
  const { perDelivery, total } = report.figures.costPerCheckedDelivery;
  assert.equal(total.valued, 1);
  assert.equal(Number(perDelivery?.maxUsd).toFixed(4), listed.toFixed(4));
  const read = report.run!.sources.filter((source) => source.adapter.startsWith('router-'));
  assert.deepEqual(
    read.map((source) => [source.adapter, source.read]),
    [
      ['router-job-record', 1],
      ['router-result', 1],
    ],
  );
  assert.equal(report.run!.routerResultsAwaitingBinding, 0);
  assert.equal(first.line.routerJobRecordsAwaiting, 0);
  // No session of the writer is on this computer, so the amount is not the whole cost.
  assert.equal(
    first.sentence,
    'Cost per verified outcome: up to 0.01 USD over 1 change checked by tests and a second model (estimate at API list prices; the cost of writing 1 change is unknown).',
  );

  // The same folder named by the host adds nothing.
  const again = await typed(t, p.world, repository, {
    TEMRAX_OBS_OBSERVATION_ROUTER_RESULTS: own,
    TEMRAX_OBS_OBSERVATION_ROUTER_JOB_RECORDS: own,
  });
  assert.deepEqual([again.line.appended, again.sentence], [0, first.sentence]);
  assert.deepEqual(reportOf(again.line).deliveries[0]?.cost, delivery?.cost);
});

test('a change keeps its proof, review and cost when the history has its number from another place', async (t) => {
  const { p, repository, collected } = await reviewed(t, undefined, true);
  const { report, line } = await collected();
  const [change, ...others] = report.deliveries;
  assert.deepEqual(others, []);
  assert.deepEqual(
    [change?.delivery, change?.state, change?.reasons],
    [String(REVIEWED), 'checked', []],
  );
  assert.deepEqual(line.proofs, { verified: 1, open: 0, earlier: 0 });
  assert.equal(line.recordsAwaitingBinding, 0);
  const { review } = change!.costByPart;
  assert.deepEqual([review?.valued, review?.gaps], [1, {}]);

  assert.equal(await run(['ui', '--no-open', '--repository', repository], p.world.host), 0);
  const page = readFileSync(JSON.parse(p.world.lines.at(-1)!).page, 'utf8');
  const [outcome, ...more] = dataOf(page).cost!.outcomes;
  assert.deepEqual(more, []);
  assert.deepEqual([outcome?.pullRequest, outcome?.state], [REVIEWED, 'verified']);
  assert.deepEqual(
    outcome?.evidence.gate.map((item) => item.decision),
    ['merge'],
  );
});

test('a fork that holds the same reviewed commit does not count the review', async (t) => {
  const { collected, cloneTo } = await reviewed(t);
  const fork = cloneTo('fork', `${GITHUB}toy-fork/toy-repo.git`);
  assert.deepEqual((await collected([], fork)).counts, [0, 0, 0]);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
});

test('clones whose folders differ only in case are two projects where the volume keeps case', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-case-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [one, other] = [join(root, 'Project'), join(root, 'project')];
  gitIn(root, ['init', '--quiet', one]);
  // The volume decides, not the platform. Where it folds case, both spellings name one clone.
  const folded = existsSync(other);
  if (!folded) gitIn(root, ['init', '--quiet', other]);
  for (const platform of ['linux', 'darwin', 'win32'] as const) {
    const kept = JSON.stringify(await projectIdentity(platform, one));
    assert.equal(namesProject(kept, await projectIdentity(platform, one)), true);
    assert.equal(namesProject(kept, await projectIdentity(platform, other)), folded, platform);
  }
});

test('the clones of one repository count the reviews of all, a renamed one still its own', async (t) => {
  const { p, repository, collected, cloneTo } = await reviewed(t);
  // The name of a GitHub repository has no case.
  const second = cloneTo('second', `git@github.com:${REVIEWED_IN.toUpperCase()}.git`);
  const args = p.args('run').map((value) => (value === repository ? second : value));
  assert.equal(await run(args, p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual((await collected([], second)).counts, [2, 0, 2]);
  assert.deepEqual((await collected()).counts, [2, 0, 2]);
  gitIn(repository, ['remote', 'set-url', 'origin', `${GITHUB}toy-org/new-name`]);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
});

test('without a GitHub origin a review counts in the clone that ran it, and in no other', async (t) => {
  const { collected, cloneTo, own } = await reviewed(t, null);
  // `temrax route` takes no repository name, so its copy can lack one. No name is not the same name.
  const nameless = { ...STRANGER, name: null };
  keepAnother(own, readdirSync(own)[0]!, null, nameless);
  assert.deepEqual((await collected()).counts, [1, 0, 1]);
  assert.deepEqual((await collected([], cloneTo('second', null))).counts, [0, 0, 0]);
});

test('naming the folder of the kept results gives the same as naming nothing', async (t) => {
  const { p, collected, own } = await reviewed(t);
  const [job] = readdirSync(own);
  keepAnother(own, job!, null, STRANGER);
  keepAnother(own, job!, 'e'.repeat(40), STRANGER);
  const facts = ({ report }: Awaited<ReturnType<typeof collected>>) => [
    report.deliveries,
    report.run,
  ];
  const plain = await collected();
  assert.deepEqual(plain.counts, [1, 0, 1]);
  const unnamed = facts(plain);
  const both = (folder: string) => ['--router-results', folder, '--router-job-records', folder];
  const spellings = [
    ['--router-results', own],
    both(`${own}/../results/`),
    // The folder above holds nothing else, and what lies in the kept one keeps its rule.
    both(join(own, '..')),
    ...(p.host.platform === 'win32' ? [both(own.toUpperCase())] : []),
  ];
  for (const options of spellings)
    assert.deepEqual(facts(await collected(options)), unnamed, options.join(' '));
});

test('a role call beside the review does not stand for the cost of writing either', async (t) => {
  const { p, collected } = await reviewed(t);
  p.api.answer = 'finished\nNothing is missing.';
  assert.equal(await run(p.args('run', ['--operation', 'role']), p.host), EXIT.passed);
  const { counts, sentence } = await collected();
  assert.deepEqual(counts, [2, 0, 2]);
  assert.match(sentence!, /; the cost of writing 1 change is unknown[;)]/u);
});

test('folders that the call names replace the kept results', async (t) => {
  const { p, collected } = await reviewed(t);
  const named = join(p.world.root, 'no-results');
  mkdirSync(named);
  const options = ['--router-results', named, '--router-job-records', named];
  const { report } = await collected(options);
  const read = report.run!.sources.filter((source) => source.adapter.startsWith('router-'));
  assert.deepEqual(
    read.map((source) => [source.adapter, source.read]),
    [
      ['router-job-record', 0],
      ['router-result', 0],
    ],
  );
  assert.deepEqual(
    report.deliveries.map(({ delivery, cost }) => [delivery, cost.valued]),
    [[String(REVIEWED), 0]],
  );
});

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
  assert.ok(sentence?.endsWith('; part of the usage has no known price or no token counts).'));
});

test('the cost of a review is open while its result is missing, and known once it is there', async (t) => {
  const { p, repository, own } = await reviewed(t);
  const elsewhere = join(p.world.root, 'elsewhere');
  const { state } = placesOf(p.world.home);
  async function review() {
    const { line } = await typed(t, p.world, repository);
    const [project] = readdirSync(join(state, 'observation'));
    const file = line.reportJson;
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
