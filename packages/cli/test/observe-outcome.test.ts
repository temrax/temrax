// What `temrax deliver` merged, read back by `temrax observe` (REQ-OBS-004): the main line moved to
// the pull request's own commit, and only the stored gate decision names the pull request. Typed in
// the project folder, the command needs no option. Every name, time and value is invented.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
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
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AmountView, ObservationReport } from '@temrax/observer';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { fetchBranch, fetchMain, startCollection } from '../src/collection.ts';
import { accountHome } from './support/account-home.ts';
import { markCaller } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import {
  API_MODEL,
  git as gitIn,
  NAME as REVIEWED_IN,
  onPlatform,
  PULL as REVIEWED,
} from './support/review-platform.ts';
import { store } from './support/timing-pull.ts';
import { gitPath, MODEL, type World } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import {
  changes,
  commit,
  decisionText,
  delivered,
  digest,
  OUTPUT,
  priceOf,
  project,
  PULL,
  put,
  sessionElsewhere,
  sha256,
  typed,
} from './support/observe-outcome.ts';

for (const level of ['tests', 'tests + review'] as const)
  test(`a fast-forward delivery is one verified outcome with its cost: ${level}`, async (t) => {
    const observe = delivered(t, level);
    const { line, report, markdown } = await observe();
    const [outcome, ...others] = report.deliveries;
    assert.ok(outcome);
    // The commit below the head names an issue in its subject and is no delivery of its own.
    assert.deepEqual(others, []);
    assert.deepEqual([outcome.delivery, outcome.state, outcome.reasons], ['3', 'checked', []]);
    assert.ok(markdown.includes(`| 3 | \`checked\` (\`${level}\`) |`));
    // The response before the first commit counts too, the one after the landing does not.
    const { costPerCheckedDelivery, unattributed } = report.figures;
    assert.deepEqual([costPerCheckedDelivery.deliveries, unattributed.valued], [1, 1]);
    assert.ok(Number(costPerCheckedDelivery.perDelivery?.minUsd) > 0);
    assert.equal(line.verifyResultsAwaitingBinding, 0);
    assert.equal((await observe()).line.appended, 0);
  });

test('a commit the gate blocked is no outcome, even on the main line', async (t) => {
  const { report } = await delivered(t, 'red')();
  assert.deepEqual(
    report.deliveries.map((item) => [item.delivery, item.state]),
    [['8', 'not_checked']],
  );
  assert.equal(report.figures.costPerCheckedDelivery.perDelivery, null);
  assert.ok(report.figures.unattributed.valued > 0);
});

test('after a delivery the page asks for the fetch, then shows the change as verified', async (t) => {
  for (const gate of ['tests', 'tests + review', 'red'] as const) {
    const { world, repository, result } = project(t, gate);
    put(
      join(placesOf(world.home).state, 'verify', 'results', 'one', 'verify-result.json'),
      JSON.stringify(result),
    );
    let html = '';
    const cost = async () => {
      const exit = await run(['ui', '--no-open', '--repository', repository], world.host);
      assert.equal(exit, EXIT.passed);
      html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
      return dataOf(html).cost!;
    };
    const main = 'refs/remotes/origin/main';
    const head = git(repository, null, 'rev-parse', main);
    git(repository, null, 'update-ref', main, `${head}~2`);
    const early = await cost();
    // A change that the gate blocked will not come with a fetch. It stands there with the reason.
    const rows = early.outcomes.map((item) => [item.pullRequest, item.state, ...item.reasons]);
    assert.deepEqual(
      [early.unfetched, rows],
      gate === 'red' ? [0, [[PULL, 'refused', 'verify_missing']]] : [1, []],
    );
    if (gate === 'red') continue;
    git(repository, null, 'update-ref', main, head);

    const { unfetched, outcomes } = await cost();
    assert.equal(unfetched, 0);
    const [outcome, ...others] = outcomes;
    assert.deepEqual(others, []);
    assert.deepEqual([outcome?.id, outcome?.state, outcome?.level], ['3', 'verified', gate]);
    assert.deepEqual(
      outcome?.evidence.gate.map((item) => item.decision),
      ['merge'],
    );
    assert.ok(outcome?.evidence.gate[0]?.at);
    assert.equal(outcome?.direct, true);
    assert.equal(outcome?.evidence.verification.length, 1);
    // 400,000 tokens out at 0.50 USD per million, and less than a cent for the rest.
    const usd = Number(outcome?.cost.max) / 1e9;
    assert.ok(usd > 0.2 && usd < 0.21, String(usd));
    const { line } = await typed(t, world, repository);
    const [store] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const file = line.reportJson;
    assertSameFigures(html, JSON.parse(readFileSync(file, 'utf8')));
    // The review took place, but its result was not collected. Its cost is unknown and not zero.
    const reviewed = gate === 'tests + review';
    const unpaid = outcome?.work.filter((entry) => entry.cost === null).map((entry) => entry.role);
    assert.deepEqual([unpaid, outcome?.complete], [reviewed ? ['review'] : [], !reviewed]);
  }
});

test('typed in the project folder, observe needs no option and ends with the cost', async (t) => {
  const { world, repository, worktree, result } = project(t, 'tests');
  const { state } = placesOf(world.home);
  // The user's projects share this folder. This repository does not know the other candidate.
  const other = { ...result, candidate: 'e'.repeat(40) };
  for (const [name, text] of [result, other].entries())
    put(join(state, 'verify', 'results', `${name}`, 'verify-result.json'), JSON.stringify(text));
  const before = world.listing(repository);
  mkdirSync(join(worktree, 'docs'));
  // Another session named itself for the same commit. This one did not, and counts as before.
  const environment = {
    ...world.host.environment,
    CLAUDE_CODE_SESSION_ID: '1f2e3d4c-0000-4000-8000-00000000000d',
  };
  await markCaller({ ...world.host, environment }, ['verify', 'run', '--repository', worktree]);
  assert.equal(readdirSync(placesOf(world.home).sessionMarks).length, 1);

  // The host may name a store and results for another project. This one never writes into the store, and
  // says nothing of results that are not its own or cannot be read.
  const foreign = join(world.root, 'foreign-store');
  mkdirSync(foreign);
  const theirs = join(world.root, 'their-results');
  put(join(theirs, 'open', 'result.json'), JSON.stringify(fixtureObject('router-result-v1.json')));
  put(join(theirs, 'large', 'result.json'), ' '.repeat(5 * 1024 * 1024));
  const first = await typed(t, world, repository, {
    TEMRAX_OBS_OBSERVATION_ROOT: foreign,
    TEMRAX_OBS_OBSERVATION_ROUTER_RESULTS: theirs,
  });
  assert.equal(first.exit, EXIT.passed);
  assert.equal(first.line.staleness.oldestUnstored, null);
  assert.ok(isAbsolute(first.line.report) && existsSync(first.line.report), first.line.report);
  const stored = first.line.report.replace(/\.md$/u, '.json');
  const { gaps } = JSON.parse(readFileSync(stored, 'utf8')) as ObservationReport;
  assert.deepEqual(
    gaps.filter(({ id }) => id === 'router_results_awaiting_binding' || id === 'source_refused'),
    [],
  );
  // Whoever names the folder in the call asks for it.
  const named = await typed(t, world, repository, {}, ['--router-results', theirs]);
  assert.notEqual(named.line.staleness.oldestUnstored, null);
  assert.equal(named.line.gaps, first.line.gaps + 2);
  // 400,000 output tokens at 0.50 USD per million are 0.20 USD. The rest of both responses, with 200
  // tokens written for one hour at 0.20 USD per million, adds 0.0001336 USD.
  assert.equal(
    first.sentence,
    'Cost per verified outcome: 0.20 USD over 1 change verified by tests (estimate at API list prices)',
  );
  assert.deepEqual([first.line.deliveries, first.line.verifyResultsAwaitingBinding], [1, 0]);
  assert.deepEqual([world.listing(repository), readdirSync(foreign)], [before, []]);

  // All worktrees and folders of the project share one place outside of it.
  const again = await typed(t, world, join(worktree, 'docs'));
  assert.deepEqual([again.line.appended, again.sentence], [0, first.sentence]);
  const places = readdirSync(join(state, 'observation'));
  assert.equal(places.length, 1);
  assert.match(places[0]!, /^project-[0-9a-f]{12}$/u);

  const outside = await typed(t, world, world.root);
  assert.deepEqual([outside.exit, outside.line.refusal], [EXIT.refused, 'missing_option']);
});

const GITHUB = 'https://github.com/';

/** One reviewed pull request whose own commit is on the main line, with its stored decision. */
async function reviewed(t: TestContext, origin: string | null = `${GITHUB}${REVIEWED_IN}.git`) {
  const p = onPlatform(t);
  const { repository, base, candidate: head } = p.world;
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  const line = p.last();
  const tree = gitIn(repository, ['rev-parse', `${head}^{tree}`]);
  const subject = { repository: REVIEWED_IN, pullRequest: REVIEWED, base, head, tree };
  function land(clone: string) {
    store(clone, 'decisions', [decisionText('tests + review', subject)]);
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
    'Cost per verified outcome: up to 0.01 USD over 1 change verified by tests and review (estimate at API list prices; the cost of writing 1 change is unknown)',
  );

  // The same folder named by the host adds nothing.
  const again = await typed(t, p.world, repository, {
    TEMRAX_OBS_OBSERVATION_ROUTER_RESULTS: own,
    TEMRAX_OBS_OBSERVATION_ROUTER_JOB_RECORDS: own,
  });
  assert.deepEqual([again.line.appended, again.sentence], [0, first.sentence]);
  assert.deepEqual(reportOf(again.line).deliveries[0]?.cost, delivery?.cost);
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
  assert.ok(sentence?.endsWith('; part of the usage has no known price or no token counts)'));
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

test('the collection after a delivery fetches the landing, and a missing origin changes nothing', async (t) => {
  const cleanups: (() => void)[] = [];
  // Registered before `project()` so server and environment teardown always runs before `removeAll`.
  t.after(() => {
    for (const runCleanup of cleanups.reverse()) runCleanup();
  });
  const { world, repository } = project(t, 'tests', false);
  const landed = git(repository, null, 'rev-parse', 'refs/remotes/origin/main');
  const known = git(repository, null, 'rev-parse', 'main');
  const origin = join(world.root, 'origin.git');
  git(repository, null, 'clone', '--quiet', '--bare', repository, origin);
  // Another pull request has landed since. The collection asks about the delivered one only.
  const tree = git(repository, null, 'rev-parse', `${landed}^{tree}`);
  const later = git(
    origin,
    '2030-01-02T04:00:00Z',
    'commit-tree',
    tree,
    '-p',
    landed,
    '-m',
    'Next (#9)',
  );
  git(origin, null, 'update-ref', 'refs/heads/main', later);
  // What else is new there is not asked for.
  git(origin, null, 'update-ref', 'refs/heads/other', landed);
  git(origin, null, 'update-ref', 'refs/tags/new', landed);
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', known);
  // The very command that `temrax deliver` starts, with a GitHub that does not answer.
  let command: readonly string[] = [];
  const background = (argv: readonly string[]) => (command = argv);
  const delivered = { checkout: repository, name: 'toy-org/toy-repo', pullRequest: PULL };
  const programs = { git: gitPath(), gh: join(world.root, 'gh') };
  accountHome(t, world.home);
  startCollection({ ...world.host, background }, { ...delivered, ...programs });
  const asked: string[] = [];
  const github = () => ({
    run: async (args: readonly string[], input: Uint8Array | null) => {
      asked.push(`${args.join(' ')} ${Buffer.from(input ?? [])}`);
      return { exit: 1, stdout: new Uint8Array() };
    },
  });
  const collected = async (source: 'mirror' | 'github' | 'landed' = 'mirror') => {
    // The local mirrors exercise Git, but cannot authorize an explicit GitHub adapter.
    if (source === 'mirror') {
      const before = asked.length;
      assert.equal(await run(command, { ...world.host, github }), EXIT.refused);
      assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'github_host_mismatch');
      assert.equal(asked.length, before);
    }
    const argv =
      source === 'mirror'
        ? ['observe', '--repository', repository, '--fetch', '--git', programs.git]
        : source === 'landed'
          ? command.filter((arg) => arg !== '--fetch')
          : command;
    assert.equal(await run(argv, { ...world.host, github }), EXIT.passed, world.lines.at(-1));
    const { collect, deliveries } = JSON.parse(world.lines.at(-1)!);
    assert.equal(collect, 'collected');
    return deliveries;
  };
  const local = () => [
    git(repository, null, 'for-each-ref', '--exclude=refs/remotes/origin/main'),
    git(repository, null, 'rev-parse', 'HEAD'),
    git(repository, null, 'status', '--porcelain'),
  ];
  const untouched = local();
  // What the user set for a fetch by hand would move, make or delete other refs.
  for (const ref of ['refs/remotes/origin/gone', 'refs/tags/own'])
    git(repository, null, 'update-ref', ref, known);
  untouched[0] = local()[0]!;
  git(repository, null, 'remote', 'add', 'origin', join(world.root, 'nowhere.git'));
  assert.equal(await collected(), 0);
  // The fetch below the check of the configuration.
  const main = 'refs/remotes/origin/main';
  const fetched = () => fetchBranch(repository, main, programs, null, 'github.com');
  // An origin that wants a password: nobody is there, so every configured way to get one stays shut.
  const slashes = (path: string) => path.replaceAll('\\', '/');
  const program = (
    path: string,
    text = `echo started >> "${slashes(join(world.root, 'started'))}"`,
  ) => {
    put(path, `#!/bin/sh\n${text}\n`);
    chmodSync(path, 0o755);
    return slashes(path);
  };
  const requests: (string | undefined)[] = [];
  const server = createServer(({ headers }, response) => {
    requests.push(headers.authorization ?? headers['x-toy']?.toString());
    response.writeHead(401, { 'www-authenticate': 'Basic realm="toy"' }).end();
  });
  const sockets = new Set<{ destroy(): void }>();
  // As a proxy it notes the host that is asked over HTTPS, and lets nobody through.
  const proxied: (string | undefined)[] = [];
  server.on('connect', ({ url }, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const priorHttpsProxy = process.env.HTTPS_PROXY;
  const priorGitDir = process.env.GIT_DIR;
  cleanups.push(() => {
    if (priorHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = priorHttpsProxy;
    if (priorGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = priorGitDir;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
    server.unref();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = program(join(world.root, 'ask'));
  git(repository, null, 'config', 'credential.helper', ask);
  git(repository, null, 'config', `credential.${address}.helper`, `!'${ask}'`);
  git(repository, null, 'config', 'core.askPass', ask);
  git(repository, null, 'config', 'core.sshCommand', ask);
  git(repository, null, 'config', 'http.extraHeader', 'X-Toy: of another configuration');
  git(repository, null, 'remote', 'set-url', 'origin', `${address}/toy.git`);
  await fetched();
  assert.deepEqual(requests, [undefined]);
  // Only the GitHub CLI of the delivery answers, with the sign-in it holds.
  const answer = "printf 'username=toy\\npassword=example\\n'";
  program(programs.gh, `test "$*" = "auth git-credential get" && ${answer}`);
  await fetched();
  const signIn = Buffer.from('toy:example').toString('base64');
  assert.equal(requests.at(-1), `Basic ${signIn}`);
  git(repository, null, 'remote', 'set-url', 'origin', 'git@example.invalid:toy-org/toy-repo.git');
  await fetched();
  // For a project on GitHub nothing but HTTPS counts, whatever its address is replaced with.
  const { length } = requests;
  git(repository, null, 'config', `url.${address}/.insteadOf`, GITHUB);
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo', 'github.com');
  assert.equal(requests.length, length);
  // The tests of the project can write its configuration after `deliver` has checked it. With a
  // setting that can name a program, the collection asks nobody.
  git(repository, null, 'remote', 'set-url', 'origin', `${address}/toy.git`);
  assert.equal(await collected(), 0);
  assert.equal(requests.length, length);
  for (const section of ['http', 'credential', `credential.${address}`, `url.${address}/`])
    git(repository, null, 'config', '--remove-section', section);
  for (const key of ['core.askPass', 'core.sshCommand'])
    git(repository, null, 'config', '--unset', key);
  assert.equal(await collected(), 0);
  assert.ok(requests.length > length);
  // An origin on GitHub is read over HTTPS, also when its address is one for SSH. A section named
  // like that address is now refused by `untrustedConfigurationKeys` (`fetchMain` never touches
  // the network), and below that check `fetchBranch` still ignores it and leads nowhere else.
  for (const [key, value] of [
    ['url', origin],
    ['uploadpack', ask],
  ])
    git(repository, null, 'config', `remote.${GITHUB}toy-org/toy-repo.git.${key}`, value!);
  git(repository, null, 'remote', 'set-url', 'origin', 'git@github.com:toy-org/toy-repo.git');
  process.env.HTTPS_PROXY = address;
  assert.equal(await collected('github'), 0);
  assert.deepEqual([...new Set(proxied)], []);
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo', 'github.com');
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
  git(repository, null, 'config', '--remove-section', `remote.${GITHUB}toy-org/toy-repo.git`);
  proxied.length = 0;
  assert.equal(await collected('github'), 0);
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
  proxied.length = 0;
  await fetchBranch(
    repository,
    'refs/remotes/origin/develop',
    programs,
    'toy-org/toy-repo',
    'git.example.org',
  );
  assert.deepEqual([...new Set(proxied)], ['git.example.org:443']);
  delete process.env.HTTPS_PROXY;
  assert.equal(git(repository, null, 'rev-parse', main), known);
  // A remote-tracking branch that stands for another branch would move that one.
  git(repository, null, 'remote', 'set-url', 'origin', origin);
  git(repository, null, 'branch', 'side', known);
  git(repository, null, 'symbolic-ref', main, 'refs/heads/side');
  assert.equal(await collected(), 0);
  assert.equal(git(repository, null, 'rev-parse', 'side'), known);
  git(repository, null, 'symbolic-ref', '--delete', main);
  git(repository, null, 'update-ref', main, known);
  git(repository, null, 'branch', '-D', 'side');
  // Its hooks stay out as well, and so does the program that a remote names for a folder:
  // `fetchMain` refuses while `remote.origin.uploadpack` is set, and `fetchBranch` ignores it.
  program(join(world.root, 'hooks', 'reference-transaction'));
  git(repository, null, 'config', 'core.hooksPath', join(world.root, 'hooks'));
  for (const [name, value] of [
    ['remote.origin.uploadpack', ask],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ['remote.origin.fetch', '+refs/heads/main:refs/heads/copy'],
    ['remote.origin.tagOpt', '--tags'],
  ])
    git(repository, null, 'config', '--add', name!, value!);
  git(repository, null, 'remote', 'set-url', 'origin', origin);
  // A variable of a surrounding Git call would send the fetch to another repository.
  process.env.GIT_DIR = join(world.root, 'nowhere.git');
  const noHooks = `core.hooksPath=${join(world.root, 'none')}`;
  assert.equal(await collected(), 0);
  assert.equal(git(repository, null, 'rev-parse', main), known);
  await fetched();
  assert.equal(git(repository, null, 'rev-parse', main), later);
  git(repository, null, '-c', noHooks, 'update-ref', main, known);
  git(repository, null, 'config', '--unset', 'remote.origin.uploadpack');
  assert.equal(await collected(), 2);
  // The settings of an ordinary project do not keep it from the fetch. Two of them clean up during a
  // fetch by hand; here the branch that the remote no longer has and the user's own tag stay.
  git(repository, null, '-c', noHooks, 'update-ref', main, known);
  for (const [key, value] of HARMLESS) git(repository, null, 'config', key, value);
  await fetchMain(repository, main, programs, null, 'github.com');
  assert.equal(git(repository, null, 'rev-parse', main), later);
  delete process.env.GIT_DIR;
  // Ask the real adapter about the fetched commits with a matching origin and recorded answers.
  git(repository, null, 'remote', 'set-url', 'origin', 'git@github.com:toy-org/toy-repo.git');
  assert.equal(await collected('landed'), 2);
  // Only the remote-tracking branch moved, and GitHub was asked about this one pull request.
  assert.deepEqual(local(), untouched);
  assert.ok(!existsSync(join(world.root, 'started')));
  assert.ok(!existsSync(join(repository, '.git', 'FETCH_HEAD')));
  assert.ok(asked.length > 0);
  assert.deepEqual(
    asked.filter((call) => !/number=3\b|pulls\/3\b/u.test(call)),
    [],
  );
});

test('a fetch asks no other remote for a missing object', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  // Git sends only what changed in a long file and needs its earlier text to build the new one.
  const text = 'A line.\n'.repeat(400);
  commit(origin, '2030-01-02T03:59:00Z', 'long.txt', text);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'long.txt', `${text}Next.`);
  // A partial clone whose other remote names a program of its own.
  const ran = join(world.root, 'ran');
  const program = put(join(world.root, 'program'), `#!/bin/sh\necho ran > "${ran}"\n`);
  chmodSync(program, 0o755);
  for (const [key, value] of [
    ['core.repositoryFormatVersion', '1'],
    ['extensions.partialClone', 'other'],
    ['remote.other.promisor', 'true'],
    ['remote.other.url', origin],
    ['remote.other.uploadpack', program.replaceAll('\\', '/')],
  ])
    git(local, null, 'config', key!, value!);
  const blob = git(local, null, 'rev-parse', 'HEAD:long.txt');
  rmSync(join(local, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.ok(!existsSync(ran));
});

test('the fetch itself asks no other remote, where plain Git starts the program that it names', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  // Git sends only what changed in a long file and needs its earlier text to build the new one.
  const text = 'A line.\n'.repeat(400);
  commit(origin, '2030-01-02T03:59:00Z', 'long.txt', text);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'long.txt', `${text}Next.`);
  // A partial clone whose other remote names a program of its own.
  const ran = join(world.root, 'ran');
  const program = put(join(world.root, 'program'), `#!/bin/sh\necho ran > "${ran}"\n`);
  chmodSync(program, 0o755);
  for (const [key, value] of [
    ['core.repositoryFormatVersion', '1'],
    ['extensions.partialClone', 'other'],
    ['remote.other.promisor', 'true'],
    ['remote.other.url', origin],
    ['remote.other.uploadpack', program.replaceAll('\\', '/')],
  ])
    git(local, null, 'config', key!, value!);
  const blob = git(local, null, 'rev-parse', 'HEAD:long.txt');
  const object = join(local, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
  const kept = join(world.root, 'kept');
  renameSync(object, kept);
  // Git by itself starts it for the missing text, so the file would show it.
  spawnSync(gitPath(), ['-C', local, 'fetch', '--quiet', 'origin'], { stdio: 'ignore' });
  assert.ok(existsSync(ran));
  rmSync(ran);
  // `fetchMain` refuses before it fetches, because the configuration names a program.
  const known = git(local, null, 'rev-parse', main);
  await fetchBranch(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.ok(!existsSync(ran));
  // The new commit cannot be built without the text. With it, the same fetch brings that commit.
  assert.equal(git(local, null, 'rev-parse', main), known);
  renameSync(kept, object);
  await fetchBranch(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.equal(git(local, null, 'rev-parse', main), git(origin, null, 'rev-parse', 'HEAD'));
  assert.notEqual(git(local, null, 'rev-parse', main), known);
  assert.ok(!existsSync(ran));
});

test('the collection fetches nothing while any setting of the closed list is there', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const origin = join(world.root, 'origin');
  git(repository, null, 'clone', '--quiet', repository, origin);
  const local = join(world.root, 'local');
  git(repository, null, 'clone', '--quiet', '--no-hardlinks', origin, local);
  commit(origin, '2030-01-02T04:00:00Z', 'next.txt', 'Next.');
  const known = git(local, null, 'rev-parse', main);
  const own = join(local, '.git', 'config');
  const before = readFileSync(own, 'utf8');
  // One key of each point: H1 with its six, H2, H3, H4 with its three, H5 with its two.
  for (const key of [
    ...['uploadpack', 'receivepack', 'vcs', 'proxy', 'proxyAuthMethod', 'serverOption'].map(
      (name) => `remote.origin.${name}`,
    ),
    'remote.a/b.url',
    'remote.example',
    'branch.main.mergeOptions',
    'branch..remote',
    'branch.example',
    'lfs.url',
    'filter.example.clean',
  ]) {
    git(local, null, 'config', key, 'x');
    await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
    assert.equal(git(local, null, 'rev-parse', main), known, key);
    writeFileSync(own, before);
  }
  // Without them the same call brings the new commit.
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null, 'github.com');
  assert.equal(git(local, null, 'rev-parse', main), git(origin, null, 'rev-parse', 'HEAD'));
  assert.notEqual(git(local, null, 'rev-parse', main), known);
});

/** Real-clock deadline that stays active even while `t.mock.timers` mocks `setTimeout`. */
function withinRealTime<T>(
  promise: Promise<T>,
  milliseconds: number,
  label: string,
  schedule: typeof globalThis.setTimeout,
  cancel: typeof globalThis.clearTimeout,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const limit = schedule(
      () => reject(new Error(`${label} after ${milliseconds} ms`)),
      milliseconds,
    );
    limit.unref();
    promise.then(
      (value) => {
        cancel(limit);
        resolve(value);
      },
      (error) => {
        cancel(limit);
        reject(error);
      },
    );
  });
}

test('the fetch for a project on GitHub asks no other address for a missing object either', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  // As a proxy it lets nobody through, so no call leaves this computer.
  const proxied: (string | undefined)[] = [];
  const sockets = new Set<{ destroy(): void }>();
  const server = createServer().on('connect', ({ url }, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  const priorHttpsProxy = process.env.HTTPS_PROXY;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    // Git asks the GitHub CLI for the password of a proxy that names a user, and starts it with its own
    // environment. There stands whether it would ask the remotes of the project for an object.
    process.env.HTTPS_PROXY = `http://toy@127.0.0.1:${port}`;
    const told = join(world.root, 'told');
    const lines = ['#!/bin/sh', `echo "$GIT_NO_LAZY_FETCH" > "${told.replaceAll('\\', '/')}"`];
    const gh = put(
      join(world.root, 'gh'),
      [...lines, "printf 'username=toy\\npassword=example\\n'", ''].join('\n'),
    );
    chmodSync(gh, 0o755);
    const programs = { git: gitPath(), gh: gh.replaceAll('\\', '/') };
    await fetchMain(
      repository,
      'refs/remotes/origin/main',
      programs,
      'toy-org/toy-repo',
      'github.com',
    );
    assert.deepEqual([...new Set(proxied)], ['github.com:443']);
    assert.equal(readFileSync(told, 'utf8').trim(), '1');
  } finally {
    if (priorHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = priorHttpsProxy;
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections();
    server.close();
    server.unref();
  }
});

test('a fetch that gets no answer ends with every program it started', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const connections: Promise<unknown>[] = [];
  const sockets = new Set<Socket>();
  let connected = () => {};
  const first = new Promise<void>((done) => (connected = done));
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.resume().on('error', () => {});
    connections.push(
      new Promise((closed) =>
        socket.on('close', () => {
          sockets.delete(socket);
          closed(undefined);
        }),
      ),
    );
    connected();
  });
  const { SystemRoot } = process.env;
  let timersEnabled = false;
  let fetchSettled = false;
  let fetched: Promise<void> | undefined;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
    // A foreign folder that looks like Windows. Its program would leave Git alone.
    const system = join(world.root, 'foreign', 'System32');
    mkdirSync(system, { recursive: true });
    if (SystemRoot !== undefined) {
      copyFileSync(join(SystemRoot, 'System32', 'where.exe'), join(system, 'taskkill.exe'));
      process.env.SystemRoot = dirname(system);
    }
    t.mock.timers.enable({ apis: ['setTimeout'] });
    timersEnabled = true;
    const programs = { git: gitPath(), gh: join(world.root, 'gh') };
    fetched = fetchMain(
      repository,
      'refs/remotes/origin/main',
      programs,
      null,
      'github.com',
    ).finally(() => {
      fetchSettled = true;
    });
    await withinRealTime(first, 20_000, 'fetch never connected', realSetTimeout, realClearTimeout);
    const began = performance.now();
    t.mock.timers.tick(35_000);
    await withinRealTime(
      fetched,
      20_000,
      'fetch did not end after timeout',
      realSetTimeout,
      realClearTimeout,
    );
    // Git's helper held the connection. By itself it would give up after 30 silent seconds.
    await withinRealTime(
      Promise.all(connections),
      20_000,
      'fetch helper kept connection open',
      realSetTimeout,
      realClearTimeout,
    );
    assert.ok(performance.now() - began < 20_000);
  } finally {
    // Cleanup always runs before `t.after(removeAll)` so a failure cannot leave a listening server,
    // a running Git tree, mocked timers or a poisoned SystemRoot behind.
    for (const socket of sockets) socket.destroy();
    if (fetched !== undefined && !fetchSettled) {
      if (timersEnabled) {
        t.mock.timers.tick(35_000);
        t.mock.timers.tick(5_000);
      }
      await withinRealTime(fetched, 5_000, 'fetch cleanup', realSetTimeout, realClearTimeout).catch(
        () => {},
      );
    }
    if (timersEnabled) t.mock.timers.reset();
    if (SystemRoot !== undefined) process.env.SystemRoot = SystemRoot;
    else delete process.env.SystemRoot;
    for (const socket of sockets) socket.destroy();
    server.close();
    server.unref();
  }
});

test('a timed-out fetch ends its credential grandchild before returning, and a missing git settles at once', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  // Refusal / error twin: a missing Git program resolves immediately without leaving a timer behind.
  const startedMissing = performance.now();
  await withinRealTime(
    fetchBranch(
      repository,
      'refs/remotes/origin/main',
      { git: join(world.root, 'missing-git'), gh: undefined },
      null,
      'github.com',
    ),
    5_000,
    'missing git did not settle',
    realSetTimeout,
    realClearTimeout,
  );
  assert.ok(performance.now() - startedMissing < 5_000);

  // Valid timeout counterpart: when the server asks for credentials and the helper blocks,
  // `fetchBranch` waits until the OS stop call and Git have ended the whole descendant tree.
  const helperSockets = new Set<Socket>();
  const helperClosed: Promise<void>[] = [];
  let helperConnected = () => {};
  const helperReady = new Promise<void>((done) => (helperConnected = done));
  const helperSignal = createNetServer((socket) => {
    helperSockets.add(socket);
    socket.resume().on('error', () => {});
    helperClosed.push(
      new Promise((closed) =>
        socket.on('close', () => {
          helperSockets.delete(socket);
          closed();
        }),
      ),
    );
    helperConnected();
  });
  const httpServer = createServer((_request, response) => {
    response.writeHead(401, { 'www-authenticate': 'Basic realm="toy"' }).end();
  });
  let timersEnabled = false;
  let fetchSettled = false;
  let fetched: Promise<void> | undefined;
  const pidFile = join(world.root, 'helper.pid');
  try {
    await new Promise<void>((done) => helperSignal.listen(0, '127.0.0.1', done));
    await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
    const signalPort = (helperSignal.address() as AddressInfo).port;
    const httpPort = (httpServer.address() as AddressInfo).port;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${httpPort}/toy.git`);
    const worker = put(
      join(world.root, 'hold-helper.mjs'),
      [
        "import { writeFileSync } from 'node:fs';",
        "import { connect } from 'node:net';",
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        `const socket = connect(${signalPort}, '127.0.0.1');`,
        "socket.on('error', () => {});",
        'setInterval(() => {}, 60_000);',
        '',
      ].join('\n'),
    );
    const slashes = (path: string) => path.replaceAll('\\', '/');
    const gh = put(
      join(world.root, 'gh-hold'),
      `#!/bin/sh\nexec "${slashes(process.execPath)}" "${slashes(worker)}"\n`,
    );
    chmodSync(gh, 0o755);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    timersEnabled = true;
    fetched = fetchBranch(
      repository,
      'refs/remotes/origin/main',
      { git: gitPath(), gh: slashes(gh) },
      null,
      'github.com',
    ).finally(() => {
      fetchSettled = true;
    });
    await withinRealTime(
      helperReady,
      20_000,
      'credential helper never started',
      realSetTimeout,
      realClearTimeout,
    );
    const helperPid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(helperPid) && helperPid > 0);
    const began = performance.now();
    t.mock.timers.tick(35_000);
    await withinRealTime(
      fetched,
      20_000,
      'fetch did not settle after stopping grandchild',
      realSetTimeout,
      realClearTimeout,
    );
    // The grandchild's connection must close promptly, and its PID must disappear once reaped
    // (on Linux a killed grandchild can linger briefly as a zombie until init reaps it).
    await withinRealTime(
      Promise.all(helperClosed),
      5_000,
      'credential grandchild kept connection open',
      realSetTimeout,
      realClearTimeout,
    );
    const deadline = performance.now() + 5_000;
    while (true) {
      try {
        process.kill(helperPid, 0);
      } catch {
        break;
      }
      assert.ok(performance.now() < deadline, 'credential grandchild stayed alive after timeout');
      await new Promise<void>((done) => realSetTimeout(done, 20).unref());
    }
    assert.ok(performance.now() - began < 10_000);
  } finally {
    for (const socket of helperSockets) socket.destroy();
    if (fetched !== undefined && !fetchSettled) {
      if (timersEnabled) {
        t.mock.timers.tick(35_000);
        t.mock.timers.tick(5_000);
      }
      await withinRealTime(fetched, 5_000, 'fetch cleanup', realSetTimeout, realClearTimeout).catch(
        () => {},
      );
    }
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Already ended.
        }
      }
    }
    if (timersEnabled) t.mock.timers.reset();
    for (const socket of helperSockets) socket.destroy();
    helperSignal.close();
    helperSignal.unref();
    httpServer.closeAllConnections();
    httpServer.close();
    httpServer.unref();
  }
});

test('a timed-out fetch continues a standalone top-level await process cleanly', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const sockets = new Set<Socket>();
  const closedAll: Promise<void>[] = [];
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.resume().on('error', () => {});
    closedAll.push(
      new Promise((closed) =>
        socket.on('close', () => {
          sockets.delete(socket);
          closed();
        }),
      ),
    );
  });
  let runner: ReturnType<typeof spawn> | undefined;
  try {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
    // Run `fetchBranch` in its own Node process with top-level await and no server or extra timer,
    // matching `main.ts`: keeping the bounded grace timer referenced prevents exit code 13.
    const collectionUrl = new URL('../src/collection.ts', import.meta.url).href;
    const entry = put(
      join(world.root, 'standalone-fetch.mjs'),
      [
        `import { fetchBranch } from ${JSON.stringify(collectionUrl)};`,
        `await fetchBranch(${JSON.stringify(repository)}, 'refs/remotes/origin/main', { git: ${JSON.stringify(gitPath())}, gh: undefined, timeoutMs: 1500 }, null, 'github.com');`,
        "console.log('CONTINUED');",
        '',
      ].join('\n'),
    );
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, [entry], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    runner = child;
    child.stdout?.on('data', (chunk) => (stdout += String(chunk)));
    child.stderr?.on('data', (chunk) => (stderr += String(chunk)));
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
      },
    );
    const { code, signal } = await withinRealTime(
      exited,
      20_000,
      'standalone fetch process did not exit',
      globalThis.setTimeout,
      globalThis.clearTimeout,
    );
    assert.equal(signal, null, stderr);
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), 'CONTINUED');
    await withinRealTime(
      Promise.all(closedAll),
      5_000,
      'standalone fetch left connection open',
      globalThis.setTimeout,
      globalThis.clearTimeout,
    );
  } finally {
    if (runner !== undefined && runner.exitCode === null && runner.signalCode === null) {
      try {
        runner.kill('SIGKILL');
      } catch {
        // Already ended.
      }
    }
    for (const socket of sockets) socket.destroy();
    server.close();
    server.unref();
  }
});

/** The changes as the finished page holds them, and its usage without one. */
async function pageOf(world: World, repository: string) {
  const exit = await run(['ui', '--no-open', '--repository', repository], world.host);
  assert.equal(exit, EXIT.passed);
  const { cost } = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
  return { outcomes: cost!.outcomes, unbound: cost!.unbound };
}

test('the page says that nobody implemented a change only when its files are those of a plan', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { mark, squash } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`;
  const name = async (minute: string, folder: string, architect: string, pull: number) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: architect };
    const now = () => new Date(`2030-01-02T${minute}:30Z`);
    const words = ['--role', 'architect', '--pull-request', String(pull)];
    const argv = ['observe', 'session', '--repository', folder, ...words];
    assert.equal(await run(argv, { ...world.host, environment, now }), EXIT.passed);
  };
  const draft = (branch: string, minute: string, file: string) => {
    const folder = join(world.root, branch);
    const from = 'refs/remotes/origin/main';
    git(repository, at(minute), 'worktree', 'add', '--quiet', '-b', branch, folder, from);
    commit(folder, at(minute), file, `Begin ${branch}`);
    return folder;
  };
  // Each architect names its change, runs a command on it and sees it land.
  const plan = draft('plan', '10:00', 'docs/plan/PLAN.md');
  await name('10:01', plan, session(1), 21);
  await mark(plan, '10:03', session(1));
  squash(plan, at('10:05'), 21);
  // Somebody whom nothing ties to the change builds on the plan, after the architect's last command.
  const built = draft('built', '10:10', 'docs/plan/M1.md');
  await name('10:11', built, session(2), 22);
  await mark(built, '10:12', session(2));
  commit(built, at('10:13'), 'built.txt', 'Build it');
  squash(built, at('10:15'), 22);
  // The architect only delivers what such an implementer wrote.
  const code = draft('code', '10:20', 'code.txt');
  await name('10:23', code, session(3), 23);
  await mark(code, '10:24', session(3));
  squash(code, at('10:25'), 23);
  sessionElsewhere(world, { '10:02': OUTPUT }, session(1));
  sessionElsewhere(world, { '10:11': OUTPUT }, session(2));
  sessionElsewhere(world, { '10:22': OUTPUT }, session(3));

  const { outcomes } = await pageOf(world, repository);
  const seen = outcomes
    .filter(({ work }) => work.some(({ role }) => role === 'architect'))
    .map(({ id, implementer, complete }) => [id, implementer, complete]);
  assert.deepEqual(
    new Map(seen.map(([id, ...rest]) => [id, rest])),
    new Map([
      ['21', ['unused', true]],
      ['22', [null, false]],
      ['23', [null, false]],
    ]),
  );
});

test('an answer of the reviewer of Codex that no file of it holds keeps the change incomplete', async (t) => {
  for (const held of ['toy-response', 'toy-other']) {
    const { world, repository, worktree } = project(t, 'tests', false);
    const [caller, reviewer] = [1, 2].map((digit) => `01a2c3d4-0000-7000-8000-00000000001${digit}`);
    const environment = { ...world.host.environment, CODEX_THREAD_ID: caller! };
    const now = () => new Date('2030-01-02T02:00:20Z');
    await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
    const [meta, ...lines] = readFileSync(
      new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
      'utf8',
    )
      .replaceAll('example-model-b', 'gpt-6.1-sol')
      .replaceAll('02T04:00', '02T02:00')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const last = lines.findLastIndex(({ payload }) => payload?.type === 'token_count');
    const { timestamp } = lines[last];
    const keep = (thread: string, fields: object, extra: object) => {
      const first = structuredClone(meta);
      Object.assign(first.payload, { id: thread, session_id: thread, cwd: world.root }, fields);
      const all = [first, ...lines.toSpliced(last, 0, { timestamp, ...extra })];
      put(
        join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
        all.map((line) => JSON.stringify(line)).join('\n') + '\n',
      );
    };
    keep(
      caller!,
      {},
      {
        type: 'event_msg',
        payload: {
          ...{ type: 'raw_response_completed', response_id: 'toy-response', usage_metadata: null },
          guardian: { parent_turn_id: 'toy', model: MODEL, incomplete_error: false },
          token_usage: null,
        },
      },
    );
    const source = { subagent: { other: 'guardian' } };
    keep(
      reviewer!,
      { parent_thread_id: caller, source },
      {
        type: 'token_usage_record',
        payload: { response_id: held },
      },
    );
    const [outcome] = (await pageOf(world, repository)).outcomes;
    const roles = outcome!.work.map(({ role }) => role);
    assert.deepEqual(roles.sort(), ['helper', 'implementer']);
    const lost = held === 'toy-response' ? undefined : 1;
    assert.equal(outcome!.missing['usage/invalid_record'], lost);
    assert.equal(outcome!.complete, lost === undefined);
  }
});

test('the page counts no time in which a conversation of Antigravity stood still', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const conversation = '0a1b2c3d-0000-4000-8000-000000000011';
  const environment = { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: conversation };
  const now = () => new Date('2030-01-02T02:51:00Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  const answer = {
    ...{ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high' },
    ...{ input_tokens: 10, cache_read_tokens: 0, output_tokens: 1 },
  };
  const calls = { tool_calls: [{ name: 'run_command', args: {} }] };
  const steps = [
    ['02:00:00', { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' }],
    ['02:00:05', { ...answer, ...calls }],
    // A step without a time takes nothing from the turn it stands in.
    [null, { source: 'MODEL', type: 'GENERIC', status: 'DONE' }],
    ['02:00:20', { ...answer, status: 'CANCELED' }],
    // Somebody opens the conversation again.
    ['02:50:00', { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' }],
    ['02:50:30', answer],
  ] as const;
  put(
    join(
      ...[world.home, '.gemini', 'antigravity', 'brain', conversation],
      ...['.system_generated', 'logs', 'transcript.jsonl'],
    ),
    steps
      .map(([time, step], step_index) =>
        JSON.stringify({ step_index, ...step, ...(time && { created_at: `2030-01-02T${time}Z` }) }),
      )
      .join('\n') + '\n',
  );
  const [outcome] = (await pageOf(world, repository)).outcomes;
  assert.deepEqual(outcome!.sessionSeconds, { implementer: 20 + 30 });
  assert.equal(outcome!.absence.helper, 'unused');
});

test('a number that the session corrects at once takes no work from its change, an early one stays', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { mark, change, squash } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000040${digit}`;
  const name = async (minute: string, folder: string, architect: string, pull: number) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: architect };
    const now = () => new Date(`2030-01-02T${minute}:30Z`);
    const words = ['--role', 'architect', '--pull-request', String(pull)];
    const argv = ['observe', 'session', '--repository', folder, ...words];
    assert.equal(await run(argv, { ...world.host, environment, now }), EXIT.passed);
  };
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  // The first architect types a number that nobody has yet, and corrects it a minute later.
  const mine = change('mine', at('10:00'));
  await name('10:05', mine, session(1), 32);
  await name('10:06', mine, session(1), 31);
  await mark(mine, '10:08', session(2));
  squash(mine, at('10:10'), 31);
  // The number goes to another change. Its own architect names it before an implementer writes it anew.
  const main = 'refs/remotes/origin/main';
  const other = change('other', at('10:20'), main);
  await name('10:21', other, session(3), 32);
  git(other, at('10:25'), 'reset', '--quiet', '--soft', main);
  commit(other, at('10:25'), 'more.txt', 'All of it');
  await mark(other, '10:26', session(4));
  squash(other, at('10:30'), 32);
  // Each answer costs a different power of two, so a sum names its answers.
  sessionElsewhere(world, { '10:04': OUTPUT, '10:06': 2 * OUTPUT }, session(1));
  sessionElsewhere(world, { '10:07': 4 * OUTPUT }, session(2));
  sessionElsewhere(world, { '10:21': 8 * OUTPUT }, session(3));
  sessionElsewhere(world, { '10:24': 16 * OUTPUT }, session(4));

  const { outcomes, unbound } = await pageOf(world, repository);
  const usd = (nano: string) => Number(nano) / 1e9;
  const costs = outcomes.flatMap(({ id, work }) =>
    ['31', '32'].includes(id)
      ? [[id, work.map(({ role, cost }) => [role, usd(cost!.max)]).sort()] as const]
      : [],
  );
  assert.deepEqual(
    new Map(costs),
    new Map([
      [
        '31',
        [
          ['architect', priceOf(2)],
          ['implementer', priceOf(4)],
        ],
      ],
      [
        '32',
        [
          ['architect', priceOf(8)],
          ['implementer', priceOf(16)],
        ],
      ],
    ]),
  );
  // What was done before the slip stays visible without a change.
  assert.equal(
    unbound.reduce((sum, { cost }) => sum + usd(cost.max), 0),
    priceOf(1),
  );
});

test('an answer at a speed without a price keeps the cost of its change incomplete', async (t) => {
  for (const speed of ['standard', 'fast']) {
    const { world, repository, worktree } = project(t, 'tests');
    const folder = realpathSync.native(worktree).replace(/[^A-Za-z0-9]/gu, '-');
    const file = join(world.home, '.claude', 'projects', folder, `${SESSION_CANARY}.jsonl`);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes('"speed":"standard"'));
    writeFileSync(file, text.replaceAll('"speed":"standard"', `"speed":"${speed}"`));
    const [outcome] = (await pageOf(world, repository)).outcomes;
    assert.equal(outcome!.complete, speed === 'standard');
    assert.equal('cost/missing_cost' in outcome!.missing, speed === 'fast');
  }
});
