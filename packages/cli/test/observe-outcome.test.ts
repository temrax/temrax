// What `temrax deliver` merged, read back by `temrax observe` (REQ-OBS-004): the main line moved to
// the pull request's own commit, and only the stored gate decision names the pull request. Typed in
// the project folder, the command needs no option. Every name, time and value is invented.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { namesProject, projectIdentity } from '../src/project-identity.ts';
import { markCaller } from '../src/session-mark.ts';
import {
  delivered,
  GITHUB,
  keepAnother,
  project,
  put,
  reviewed,
  STRANGER,
  typed,
} from './support/observe-outcome.ts';
import { git } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import {
  API_MODEL,
  git as gitIn,
  NAME as REVIEWED_IN,
  PULL as REVIEWED,
} from './support/review-platform.ts';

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
    // A change that the gate blocked will not come with a fetch.
    assert.deepEqual([early.unfetched, early.outcomes], [gate === 'red' ? 0 : 1, []]);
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
    const file = join(placesOf(world.home).state, 'observation', store!, line.reportJson);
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

  // The host may name a store for another project. This one never writes into it.
  const foreign = join(world.root, 'foreign-store');
  mkdirSync(foreign);
  const first = await typed(t, world, repository, { TEMRAX_OBS_OBSERVATION_ROOT: foreign });
  assert.equal(first.exit, EXIT.passed);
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
    JSON.parse(readFileSync(join(store, line.reportJson), 'utf8'));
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
