// What `temrax deliver` merged, read back by `temrax observe` (REQ-OBS-004): the main line moved to
// the pull request's own commit, and only the stored gate decision names the pull request. Typed in
// the project folder, the command needs no option. Every name, time and value is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AmountView, ObservationReport } from '@temrax/observer';
import { ROUTED_WORKER } from '@temrax/telemetry';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { namesProject, PROJECT_FILE, projectIdentity } from '../src/project-identity.ts';
import { fetchBranch, fetchMain, startCollection } from '../src/collection.ts';
import { accountHome } from './support/account-home.ts';
import { markCaller, markJob } from '../src/session-mark.ts';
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
import { gitPath, makeWorld, MODEL, type World } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';

const PULL = 3;
const digest = (digit: string) => digit.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
type Gate = 'tests' | 'tests + review' | 'red';

function put(file: string, text: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

function commit(folder: string, at: string, file: string, message: string): string {
  put(join(folder, file), `${message}\n`);
  git(folder, at, 'add', '--', file);
  git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
  return git(folder, null, 'rev-parse', 'HEAD');
}

function decisionText(gate: Gate, subject: object): string {
  const record = fixtureObject('decision-212.json');
  const open = gate !== 'red';
  Object.assign(record, {
    decision: open ? 'merge' : 'block',
    effectLevel: 'required',
    disclosures: [],
    subject,
    reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
  });
  if (gate !== 'tests + review') record.required.assignments = [];
  record.inputs.verify = open ? digest('d') : null;
  record.inputs.verdicts = gate === 'tests + review' ? [digest('e')] : [];
  return canonicalGovernanceText(parseGovernanceRecord(JSON.stringify(record), 'gate-decision'));
}

/**
 * One change on the main line as a fast-forward, with the stored records of its delivery. The
 * session that made it in its own worktree is recorded unless `session` is false.
 */
function project(t: TestContext, gate: Gate, session = true) {
  const world = makeWorld(t);
  const repository = join(world.root, 'project');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  put(join(repository, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(repository, null, 'add', '--', 'temrax.config.json');
  const base = commit(repository, '2030-01-01T00:00:00Z', 'README.md', 'Start');
  const worktree = join(world.root, 'change');
  git(
    repository,
    '2030-01-02T02:59:00Z',
    ...['worktree', 'add', '--quiet', '-b', 'fix/total', worktree],
  );
  commit(worktree, '2030-01-02T03:00:05Z', 'test.txt', 'Show the wrong total (#8)');
  const head = commit(worktree, '2030-01-02T03:00:10Z', 'total.txt', 'Fix the total');
  const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
  const subject = { repository: 'toy-org/toy-repo', pullRequest: PULL, base, head, tree };
  store(repository, 'decisions', [decisionText(gate, subject)], '2030-01-02T03:00:15Z');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);

  const result = Object.assign(fixtureObject('verify-result-v1.json'), { candidate: head });
  if (!session) return { world, repository, worktree, result };
  const folder = realpathSync.native(worktree);
  const transcript = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  );
  put(
    join(
      world.home,
      ...['.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'), `${SESSION_CANARY}.jsonl`],
    ),
    transcript
      .replaceAll('example-session-1', SESSION_CANARY)
      .replaceAll('example-model-a', MODEL)
      .replaceAll('"output_tokens":40,', '"output_tokens":400000,')
      .replaceAll('"/work/example-project"', JSON.stringify(folder)),
  );
  return { world, repository, worktree, result };
}

function delivered(t: TestContext, gate: Gate) {
  const { world, repository, result } = project(t, gate);
  const results = dirname(
    put(join(world.root, 'results', 'verify-result.json'), JSON.stringify(result)),
  );
  const root = join(world.root, 'observations');
  mkdirSync(root);
  return async () => {
    const args = ['--repository', repository, '--root', root, '--verify-results', results];
    assert.equal(await run(['observe', ...args], world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    return { line, report, markdown: readFileSync(line.report, 'utf8') };
  };
}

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

/** Types `temrax observe` in a folder; the answer is the line for programs and the last sentence. */
async function typed(
  t: TestContext,
  world: World,
  folder: string,
  variables = {},
  options: readonly string[] = [],
) {
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(folder);
  const environment = { ...world.host.environment, ...variables };
  const exit = await run(['observe', ...options], { ...world.host, environment });
  process.chdir(before);
  return {
    exit,
    line: JSON.parse(world.lines.at(-1)!),
    sentence: world.output.stderr.trimEnd().split('\n').at(-1),
  };
}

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

/**
 * A session that began in a folder and answered at these minutes with this much output. The
 * user asked for each answer 20 seconds before.
 */
function sessionElsewhere(
  world: World,
  answers: Readonly<Record<string, number>>,
  session = SESSION_CANARY,
  folder = join(world.root, 'elsewhere'),
) {
  const lines = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  ).split('\n');
  const [question, line] = lines;
  const entries = Object.entries(answers).flatMap(([minute, tokens]) => {
    const asked = new Date(Date.parse(`2030-01-02T${minute}:00Z`) - 20_000).toISOString();
    const from = { sessionId: session, cwd: folder, timestamp: asked };
    const prompt = { ...JSON.parse(question!), ...from };
    const entry = JSON.parse(line!);
    Object.assign(entry, {
      sessionId: session,
      cwd: folder,
      timestamp: `2030-01-02T${minute}:00.000Z`,
      requestId: `request-${minute}`,
    });
    Object.assign(entry.message, {
      id: `message-${minute}`,
      model: MODEL,
      stop_reason: 'end_turn',
    });
    // Only the output costs something.
    const answer = JSON.stringify(entry, (key, value) =>
      typeof value === 'number' ? (key === 'output_tokens' ? tokens : 0) : value,
    );
    return [JSON.stringify(prompt), answer];
  });
  return put(
    join(
      ...[world.home, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-')],
      `${session}.jsonl`,
    ),
    entries.join('\n') + '\n',
  );
}

/** Changes that land on the main line, and sessions that leave marks while they work on them. */
function changes(world: World, repository: string) {
  const main = () => git(repository, null, 'rev-parse', 'refs/remotes/origin/main');
  const land = (worktree: string, at: string, title: string, ...parents: string[]) => {
    const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
    const before = [main(), ...parents].flatMap((parent) => ['-p', parent]);
    const landed = git(repository, at, 'commit-tree', tree, ...before, '-m', title);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', landed);
  };
  return {
    main,
    mark(folder: string, minute: string, session = SESSION_CANARY) {
      const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session };
      const now = () => new Date(`2030-01-02T${minute}:30Z`);
      return markCaller({ ...world.host, environment, now }, [
        ...['verify', 'run', '--repository', folder],
      ]);
    },
    change(name: string, at: string, from = 'main') {
      const worktree = join(world.root, name);
      git(repository, at, ...['worktree', 'add', '--quiet', '-b', name, worktree], from);
      commit(worktree, at, `${name}.txt`, `Change ${name}`);
      return worktree;
    },
    squash: (worktree: string, at: string, pull: number) =>
      land(worktree, at, `Land it (#${pull})`),
    /** The preset button on GitHub: the branch lands as it is, below a merge commit. */
    merge: (worktree: string, at: string, pull: number) =>
      land(
        ...[worktree, at, `Merge pull request #${pull} from toy-org/branch`],
        git(worktree, null, 'rev-parse', 'HEAD'),
      ),
  };
}

async function reported(t: TestContext, world: World, repository: string) {
  const { exit, line } = await typed(t, world, repository);
  assert.equal(exit, EXIT.passed);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const file = line.reportJson;
  const report: ObservationReport = JSON.parse(readFileSync(file, 'utf8'));
  return { line, report };
}

/** The author's cost and the architect's by change, and the cost that no change holds. */
const costsOf = ({ deliveries, figures }: ObservationReport) => ({
  ...Object.fromEntries(
    deliveries.flatMap(({ delivery, cost, costByPart: { worker, architect } }) =>
      cost.valued ? [[delivery, [Number(worker?.maxUsd), Number(architect?.maxUsd)]]] : [],
    ),
  ),
  none: Number(figures.unattributed.maxUsd),
});

const OUTPUT = 100_000;
/** The price of so many answers of that size, at 0.50 USD per million. */
const priceOf = (answers: number) => (answers * OUTPUT * 0.5) / 1e6;

for (const inside of [false, true])
  test(`a session with several changes is divided at its marks, begun ${inside ? 'in the first one' : 'elsewhere'}`, async (t) => {
    const { world, repository } = project(t, 'tests', false);
    const { mark, change, squash } = changes(world, repository);
    // Main ends with a commit of no pull request. A session looks at it and makes nothing of it.
    git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
    commit(repository, '2030-01-02T09:50:00Z', 'note.txt', 'Write a note');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
    const looking = '1f2e3d4c-0000-4000-8000-00000000000e';
    await mark(repository, '09:55', looking);

    // Each answer costs a different power of two, so a sum names its answers.
    const unit = OUTPUT;
    const answers = {
      '10:00': unit, // reading before the first change: first
      '10:03': 128 * unit, // before a check of the second, which lands later: second
      '10:04': 2 * unit, // before the amended commit was checked: first
      '10:06': 4 * unit, // while the first change lands: first
      '10:08': 8 * unit, // after that landing: second
      '10:11': 16 * unit, // before the check of the third: no landed change
      '10:13': 32 * unit, // before the last check of the second: second
      '10:17': 64 * unit, // after the last landing: no change
    };
    const words = {
      '10:01': unit, // before it named the first change
      '10:09': 2 * unit, // before its command for the second one, though the first had landed
      '10:15': 4 * unit, // after its last word: no change
    };
    const usd = priceOf;
    // The implementer's cost and the architect's.
    const expected = {
      21: [usd(1 + 2 + 4), usd(1)],
      22: [usd(128 + 8 + 32), usd(2)],
      none: usd(16 + 64 + 4 + 256),
    };
    const observe = () => reported(t, world, repository);
    const costs = costsOf;
    /** What both sessions have said by then. */
    const talk = (until = '24:00') => {
      const said = (all: Readonly<Record<string, number>>) =>
        Object.fromEntries(Object.entries(all).filter(([minute]) => minute <= until));
      const folder = inside ? realpathSync.native(join(world.root, 'first')) : undefined;
      sessionElsewhere(world, said(answers), SESSION_CANARY, folder);
      sessionElsewhere(world, said(words), steering);
      sessionElsewhere(world, { '09:54': 256 * unit }, looking);
    };

    // Another session steers both changes and says so. It names the pull requests, not a commit.
    const steering = '1f2e3d4c-0000-4000-8000-00000000000b';
    const steer = (minute: string, pull: number) =>
      run(['observe', 'session', '--role', 'architect', '--pull-request', `${pull}`], {
        ...world.host,
        environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: steering },
        now: () => new Date(`2030-01-02T${minute}:30Z`),
      });
    const before = process.cwd();
    t.after(() => process.chdir(before));
    process.chdir(repository);
    assert.deepEqual([await steer('10:03', 21), await steer('10:14', 22)], [0, 0]);
    assert.equal(JSON.parse(world.lines.at(-1)!).session, 'marked');
    process.chdir(before);

    // The first change: checked, amended, checked again and landed. The second one had a word between.
    const first = change('first', '2030-01-02T10:01:00Z');
    const second = change('second', '2030-01-02T10:01:30Z');
    await mark(first, '10:02');
    await mark(second, '10:03');
    git(
      first,
      '2030-01-02T10:03:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '--amend',
      '-m',
      'New',
    );
    await mark(first, '10:05');
    squash(first, '2030-01-02T10:07:00Z', 21);
    // `temrax deliver` collects after each landing, so one of the two worlds collects here, too.
    if (inside) {
      talk('10:06');
      const { report } = await observe();
      assert.deepEqual(costs(report), { 21: expected[21], none: usd(128 + 256) });
    }
    // A third one starts at the new main line and never lands.
    git(repository, null, 'update-ref', 'refs/heads/main', 'refs/remotes/origin/main');
    await mark(second, '10:10');
    await mark(change('third', '2030-01-02T10:11:00Z'), '10:12');
    // A command of the steering session on that commit keeps the role it named.
    await mark(second, '10:13', steering);
    await mark(second, '10:14');
    squash(second, '2030-01-02T10:16:00Z', 22);
    // Its folder and its branch are gone before anybody collects.
    git(repository, null, 'worktree', 'remove', '-f', second);
    git(repository, null, 'branch', '--quiet', '-D', 'second');
    // A check of the main line after the landing is no work on another change.
    await mark(repository, '10:18');

    // Two files that hold no mark: a write cut short, and a version of a later Temrax.
    const marks = placesOf(world.home).sessionMarks;
    put(join(marks, `${digest('a')}.json`), '{"schemaVersion":2,"kind":"session-ma');
    put(join(marks, `${digest('b')}.json`), '{"schemaVersion":4,"kind":"session-mark"}');

    talk();
    // A session without a mark that began at the same place outside is none of this project's.
    sessionElsewhere(world, answers, '1f2e3d4c-0000-4000-8000-00000000000c');
    const { report } = await observe();
    assert.deepEqual(costs(report), expected);
    const read = report.run!.sources.find(({ adapter }) => adapter === 'claude-transcript');
    assert.equal(read?.read, 3);
    assert.deepEqual(
      report.gaps
        .filter((gap) => gap.adapter === 'session-mark' && gap.key)
        .map(({ key, records }) => [key, records]),
      [
        ['source/invalid_record', 1],
        ['source/unknown_format_version', 1],
      ],
    );
    // Neither a session's name nor a folder stands in a mark or in the store.
    for (const file of world.listing(join(world.home, '.temrax'))) {
      const path = join(world.home, '.temrax', file);
      if (!statSync(path).isFile()) continue;
      const text = readFileSync(path, 'utf8');
      for (const canary of [
        SESSION_CANARY,
        steering,
        'elsewhere',
        JSON.stringify(world.root).slice(1, -1),
      ])
        assert.ok(!text.includes(canary), `${canary} in ${file}`);
    }
    assert.deepEqual(
      report.deliveries
        .find(({ delivery }) => delivery === '21')
        ?.process.roles?.map((r) => r.role),
      ['architect', 'author'],
    );
    // Seconds of work and of waiting for the user, and from the first question to the landing.
    // Nobody waits for the user while either session works, so the first two add up to the third.
    assert.deepEqual(
      report.deliveries
        .filter(({ delivery }) => delivery in expected)
        .map(({ process: { secondsByPhase, waitSecondsByReason, startToMergeSeconds } }) => [
          secondsByPhase?.turn,
          waitSecondsByReason?.owner,
          startToMergeSeconds,
        ]),
      [
        // Three answers of the implementer and one of the architect, from 09:59:40 to 10:07:00.
        [4 * 20, 440 - 4 * 20, 440],
        // The same for the second, from 10:02:40 to 10:16:00. The architect waited for the user
        // while the implementer went back to the first change.
        [4 * 20, 800 - 4 * 20, 800],
      ],
    );

    // Nothing is needed any more: the folders and the session's own file are gone.
    git(repository, null, 'worktree', 'remove', '-f', first);
    rmSync(join(world.home, '.claude'), { recursive: true });
    const again = await observe();
    assert.deepEqual([again.line.appended, costs(again.report)], [0, expected]);
  });

test('work before the branch of the first mark can have begun belongs to no change', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { main, mark, change, squash, merge } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const branch = (folder: string, minute: string, name: string) => {
    git(folder, at(minute), 'checkout', '--quiet', '--no-track', '-b', name, main());
    commit(folder, at(minute), `${name}.txt`, `Change ${name}`);
  };
  const rebase = (folder: string, minute: string) =>
    git(folder, at(minute), '-c', 'commit.gpgSign=false', 'rebase', '--quiet', main());
  const from = (name: string) => realpathSync.native(join(world.root, name));
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');

  // Two sessions stay in their folder: one made another commit there first, one only this change.
  const busy = change('busy', at('09:08'));
  const rebased = join(world.root, 'rebased');
  git(repository, at('09:04'), 'worktree', 'add', '--quiet', '-b', 'rebased', rebased, 'main');
  // Somebody else lands a change, and main moves while all of them are at work.
  squash(change('others', at('09:20')), at('09:30'), 30);
  const late = change('late', at('09:40'), main());
  const button = change('button', at('09:41'), main());
  const moved = change('moved', at('09:50'), main());
  branch(repository, '09:42', 'fresh');
  branch(busy, '09:43', 'next');
  commit(rebased, at('09:51'), 'rebased.txt', 'Change rebased');

  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000010${digit}`;
  await mark(late, '10:00', session(1));
  await mark(repository, '10:01', session(2));
  await mark(busy, '10:02', session(3));
  await mark(button, '10:03', session(4));
  squash(late, at('10:05'), 31);
  squash(repository, at('10:06'), 32);
  squash(busy, at('10:07'), 33);
  merge(button, at('10:08'), 34);
  // Both were written before the landings above and put on top of them for their own.
  rebase(moved, '10:20');
  rebase(rebased, '10:21');
  await mark(moved, '10:22', session(5));
  await mark(rebased, '10:23', session(6));
  squash(moved, at('10:25'), 35);
  squash(rebased, at('10:26'), 36);

  // Each answer costs a different power of two, so a sum names its answers.
  const answer = (power: number) => 2 ** power * OUTPUT;
  sessionElsewhere(world, { '09:00': answer(0), '09:35': answer(1) }, session(1));
  sessionElsewhere(
    world,
    { '09:05': answer(2), '09:36': answer(3) },
    session(2),
    realpathSync.native(repository),
  );
  sessionElsewhere(world, { '09:07': answer(4), '09:37': answer(5) }, session(3), from('busy'));
  git(
    repository,
    null,
    'worktree',
    'add',
    '--quiet',
    '-b',
    'idle',
    join(world.root, 'idle'),
    'main',
  );
  sessionElsewhere(world, { '09:03': answer(6), '09:38': answer(7) }, session(4), from('idle'));
  sessionElsewhere(
    world,
    { '09:01': answer(8), '09:45': answer(9), '10:12': answer(10) },
    session(5),
  );
  sessionElsewhere(
    world,
    { '09:06': answer(11), '10:13': answer(12) },
    session(6),
    from('rebased'),
  );

  const usd = (...powers: number[]) => priceOf(powers.reduce((sum, power) => sum + 2 ** power, 0));
  const { report } = await reported(t, world, repository);
  assert.deepEqual(costsOf(report), {
    31: [usd(1), 0],
    // Nothing else is known of the session, so its reading before main moved counts, too.
    32: [usd(2, 3), 0],
    33: [usd(5), 0],
    34: [usd(7), 0],
    // The rebase moved the branch to 10:08. Its work began after the landing of 09:30.
    35: [usd(9, 10), 0],
    36: [usd(11, 12), 0],
    none: usd(0, 4, 6, 8),
  });
});

for (const recorded of [[], [42], [41, 42]])
  test(`a branch does not get the work of the one below it, whose landing is ${recorded.includes(41) ? 'recorded' : 'unknown'}, ${recorded.length} decisions`, async (t) => {
    const { world, repository } = project(t, 'tests', false);
    const { main, mark, change, squash } = changes(world, repository);
    const at = (minute: string) => `2030-01-02T${minute}:00Z`;
    const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000020${digit}`;
    git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');

    // The upper branch starts on the lower one. Each has a commit that its session marked, and one above.
    const lower = change('lower', at('10:00'));
    await mark(lower, '10:01', session(1));
    const head = commit(lower, at('10:02'), 'second.txt', 'More of the lower change');
    const upper = change('upper', at('10:05'), 'lower');
    await mark(upper, '10:06', session(2));
    commit(upper, at('10:10'), 'more.txt', 'More of the upper change');
    await mark(upper, '10:11', session(2));

    // Two landings by hand. The second one is the lower branch, edited on the way.
    squash(change('others', at('10:06')), at('10:07'), 40);
    const edited = change('edited', at('10:07'), main());
    commit(edited, at('10:07'), 'lower.txt', 'Change lower, with a suggestion');
    commit(edited, at('10:07'), 'second.txt', 'More of the lower change');
    squash(edited, at('10:08'), 41);
    squash(upper, at('10:15'), 42);
    const record = (pulls: readonly number[]) => {
      if (pulls.length === 0) return;
      // Both heads hold the lower commits, and only the upper one was marked itself.
      const decided = (pullRequest: number, head: string) =>
        decisionText('tests', {
          ...{ repository: 'toy-org/toy-repo', pullRequest, base: main(), head },
          tree: git(repository, null, 'rev-parse', `${head}^{tree}`),
        });
      const above = git(upper, null, 'rev-parse', 'HEAD');
      const texts = pulls.map((pull) => decided(pull, pull === 41 ? head : above));
      store(repository, 'decisions', texts, at('10:15'));
    };
    record(recorded);

    sessionElsewhere(world, { '09:58': OUTPUT }, session(1));
    sessionElsewhere(world, { '10:04': 2 * OUTPUT, '10:09': 4 * OUTPUT }, session(2));
    /** The costs, and the work that the upper change does not get because of a doubt. */
    const shown = async () => {
      const { report } = await reported(t, world, repository);
      const { coverage } = report.deliveries.find(({ delivery }) => delivery === '42')!;
      return [costsOf(report), coverage.gapEvents['attribution/missing_source'] ?? 0];
    };
    const both = { 41: [priceOf(1), 0], 42: [priceOf(2 + 4), 0], none: 0 };
    if (recorded.includes(41)) return assert.deepEqual(await shown(), [both, 0]);
    // The amount can be too low, so the change says that a part of it may be missing.
    const upperOnly = [{ 42: [priceOf(2 + 4), 0], none: priceOf(1) }, 1];
    assert.deepEqual(await shown(), upperOnly);
    assert.deepEqual(await shown(), upperOnly);
    record([41, 42]);
    assert.deepEqual(await shown(), [both, 0]);
  });

test('a number that an older landing had already takes no work from the changes since', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const { main, mark, change } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  // The history came from another repository, where the numbers went further.
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  commit(repository, at('04:00'), 'imported.txt', 'Imported (#25)');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');

  const records: string[] = [];
  let stored: string | undefined;
  for (const [index, pullRequest] of [20, 21, 22, 25].entries()) {
    const minute = (second: number) => `1${index}:0${second}`;
    const base = main();
    const worktree = change(`change-${pullRequest}`, at(minute(1)), base);
    const session = `1f2e3d4c-0000-4000-8000-00000000040${index}`;
    await mark(worktree, minute(2), session);
    sessionElsewhere(world, { [minute(0)]: 2 ** index * OUTPUT }, session);
    // `temrax deliver` moves the main line to the head itself.
    const head = git(worktree, null, 'rev-parse', 'HEAD');
    const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base, head, tree };
    records.push(decisionText('tests', subject));
    stored = store(repository, 'decisions', records, at(minute(4)), stored);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  }
  const { report } = await reported(t, world, repository);
  assert.deepEqual(costsOf(report), {
    20: [priceOf(1), 0],
    21: [priceOf(2), 0],
    22: [priceOf(4), 0],
    25: [priceOf(8), 0],
    none: 0,
  });
});

/** Sessions, branches and landings on GitHub by hand, before and after somebody fetched the heads. */
function byHand(t: TestContext) {
  const { world, repository } = project(t, 'tests', false);
  const own = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  const records: string[] = [];
  let stored: string | undefined;
  return {
    ...own,
    at,
    world,
    repository,
    session: (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`,
    says: (session: string, answers: Readonly<Record<string, number>>) =>
      sessionElsewhere(
        world,
        Object.fromEntries(Object.entries(answers).map(([when, count]) => [when, count * OUTPUT])),
        session,
      ),
    /** A branch from the main line whose one commit writes this file. */
    writes(name: string, minute: string, file: string, text: string) {
      const worktree = join(world.root, name);
      const add = ['worktree', 'add', '--quiet', '-b', name, worktree, own.main()];
      git(repository, at(minute), ...add);
      commit(worktree, at(minute), file, text);
      return worktree;
    },
    fetched(pull: number, folder: string, revision = 'HEAD') {
      const head = git(folder, null, 'rev-parse', revision);
      git(repository, null, 'update-ref', `refs/pull/${pull}/head`, head);
    },
    /** The gate decides about the head of a folder, on the main line of this moment. */
    decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
      const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
      const subject = { repository: 'toy-org/toy-repo', pullRequest, base: own.main(), head, tree };
      records.push(decisionText(gate, subject));
      stored = store(repository, 'decisions', records, at(minute), stored);
    },
    /** One commit on the main line, as GitHub writes it for a branch that main moved away from. */
    landed(message: string, minute: string, branch: string, ...parents: string[]) {
      const [tree] = git(repository, null, 'merge-tree', '--write-tree', own.main(), branch).split(
        '\n',
      );
      const over = [own.main(), ...parents].flatMap((parent) => ['-p', parent]);
      const commit = git(repository, at(minute), 'commit-tree', tree!, ...over, '-m', message);
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', commit);
    },
    remove(folder: string) {
      const branch = git(folder, null, 'rev-parse', '--abbrev-ref', 'HEAD');
      git(repository, null, 'worktree', 'remove', '-f', folder);
      git(repository, null, 'branch', '--quiet', '-D', branch);
    },
    report: async () => (await reported(t, world, repository)).report,
    /** Whether the page says that a change may be missing. */
    missing: async () => {
      assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
      return dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8')).cost!.unnamed;
    },
    costs: async () => costsOf((await reported(t, world, repository)).report),
  };
}
/** The changes that say that a part of their work may be missing. */
const doubted = ({ deliveries }: ObservationReport) =>
  deliveries
    .filter(({ coverage }) => coverage.gapEvents['attribution/missing_source'])
    .map(({ delivery }) => delivery);

test('a stacked branch that merged main keeps its own work, below a landing that somebody edited', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, fetched, costs } = byHand(t);
  const base = change('base', at('10:00'));
  await mark(base, '10:01', session(1));
  const top = change('top', at('10:05'), 'base');
  await mark(top, '10:06', session(2));
  squash(writes('edited', '10:07', 'base.txt', 'With a suggestion'), at('10:08'), 10);
  git(
    ...[top, at('10:09'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit'],
    ...['-X', 'ours', main()],
  );
  await mark(top, '10:10', session(2));
  squash(top, at('10:12'), 11);
  says(session(1), { '09:58': 1 });
  says(session(2), { '10:04': 2, '10:08': 4 });
  assert.deepEqual(await costs(), { 11: [priceOf(2 + 4), 0], none: priceOf(1) });
  fetched(10, base);
  fetched(11, top);
  assert.deepEqual(await costs(), { 10: [priceOf(1), 0], 11: [priceOf(2 + 4), 0], none: 0 });
});

for (const whole of [true, false])
  test(`a branch that lands twice gives each landing its own work, the first head ${whole ? 'marked' : 'without a mark'}`, async (t) => {
    const { at, session, says, change, writes, mark, squash, fetched, costs } = byHand(t);
    const branch = change('twice', at('10:00'));
    await mark(branch, '10:01', session(1));
    if (!whole) commit(branch, at('10:01'), 'more.txt', 'More');
    const first = git(branch, null, 'rev-parse', 'HEAD');
    squash(branch, at('10:02'), 10);
    // The main line moves, so the second landing has other files than the branch.
    squash(writes('others', '10:03', 'others.txt', 'Others'), at('10:04'), 40);
    commit(branch, at('10:05'), 'twice.txt', 'Again');
    await mark(branch, '10:06', session(1));
    squash(writes('hand', '10:07', 'twice.txt', 'Again'), at('10:08'), 11);
    says(session(1), { '09:58': 1, '10:04': 2 });
    assert.deepEqual(
      await costs(),
      whole ? { 10: [priceOf(1), 0], none: priceOf(2) } : { none: priceOf(1 + 2) },
    );
    fetched(10, branch, first);
    fetched(11, branch);
    assert.deepEqual(await costs(), { 10: [priceOf(1), 0], 11: [priceOf(2), 0], none: 0 });
  });

test('a copy of a change does not get it when Git names the branch that landed', async (t) => {
  const { at, session, says, writes, mark, squash, merge, fetched, report } = byHand(t);
  // The preset button names its branch itself. Its files are those of the copy.
  const one = writes('one', '10:00', 'same.txt', 'Same');
  const copy = writes('copy', '10:01', 'same.txt', 'Same');
  await mark(one, '10:02', session(1));
  await mark(copy, '10:03', session(2));
  merge(one, at('10:04'), 12);
  // The head of the second pull request was fetched, and no session marked it.
  const plain = writes('plain', '10:05', 'plain.txt', 'Plain');
  const second = writes('second', '10:06', 'plain.txt', 'Plain');
  await mark(second, '10:07', session(3));
  squash(plain, at('10:08'), 13);
  fetched(13, plain);
  says(session(1), { '09:58': 1 });
  says(session(2), { '09:59': 2 });
  says(session(3), { '10:06': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2 + 4) });
  // A copy can also be an earlier form of what landed, and nothing here tells them apart.
  assert.deepEqual(doubted(shown), ['12', '13']);
});

test('a change that the gate let through has its author after every button of GitHub that names it', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, ...hand } = byHand(t);
  const { decided, landed, remove, report } = hand;
  const others = (minute: string, pull: number) =>
    squash(change(`others-${pull}`, at(minute), main()), at(minute), pull);
  let minute = 600;
  let answers = 1;
  /** A session builds two commits, the gate lets them through, and somebody lands them five minutes later. */
  const deliver = async (
    pull: number,
    moved: boolean,
    land: (when: string, head: string) => void,
    issue = true,
  ) => {
    const when = (after: number) => {
      const time = minute + after;
      return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}`;
    };
    const folder = change(`change-${pull}`, at(when(1)), main());
    if (issue)
      commit(folder, at(when(2)), `more-${pull}.txt`, `Mention the wrong total (#${800 + pull})`);
    await mark(folder, when(3), `1f2e3d4c-0000-4000-8000-0000000005${pull}`);
    says(`1f2e3d4c-0000-4000-8000-0000000005${pull}`, { [when(0)]: answers });
    decided(pull, folder, when(4));
    if (moved) others(when(5), 100 + pull);
    const head = git(folder, null, 'rev-parse', 'HEAD');
    land(when(9), head);
    remove(folder);
    minute += 10;
    answers *= 2;
  };
  /** "Rebase and merge" writes each commit anew. */
  const rebase = (when: string, head: string) => {
    const base = git(repository, null, 'merge-base', main(), head);
    for (const one of git(repository, null, 'rev-list', '--reverse', `${base}..${head}`).split(
      '\n',
    )) {
      const files = [`--merge-base=${one}^`, main(), one];
      const [tree] = git(repository, null, 'merge-tree', '--write-tree', ...files).split('\n');
      const words = git(repository, null, 'log', '-1', '--format=%s', one);
      const written = git(repository, at(when), 'commit-tree', tree!, '-p', main(), '-m', words);
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', written);
    }
  };
  await deliver(12, true, (when, head) => landed('Bring it (#12)', when, head));
  await deliver(13, false, (when, head) => landed('Bring it', when, head, head));
  await deliver(14, true, (when, head) => landed('Bring it', when, head, head));
  await deliver(15, true, (when, head) =>
    landed('Merge pull request #15 from toy-org/change-15', when, head, head),
  );
  await deliver(16, false, rebase);
  // Another commit came after the decision, so what landed is not what was let through.
  const more = (when: string, head: string) => {
    const files = git(repository, null, 'rev-parse', `${head}^{tree}`);
    rebase(when, git(repository, at(when), 'commit-tree', files, '-p', head, '-m', 'One more'));
  };
  await deliver(10, false, more);
  await deliver(11, false, more, false);
  // Git holds nothing that names these two, so they stay unknown.
  await deliver(17, true, rebase);
  await deliver(18, true, (when, head) => landed('Bring it', when, head));
  // Main stood still, so the landed files prove what was tested, whatever the title says.
  await deliver(28, false, (when, head) => landed('Bring it (#28)', when, head));
  await deliver(29, false, (when, head) => landed('Bring it', when, head));
  // Two other pull requests bring the same files one after the other. Nobody merged this one.
  await deliver(19, false, (when, head) => {
    for (const [index, revision] of [`${head}^`, head].entries()) {
      const files = git(repository, null, 'rev-parse', `${revision}^{tree}`);
      const title = `A part of it (#${20 + index})`;
      const part = git(repository, at(when), 'commit-tree', files, '-p', main(), '-m', title);
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', part);
    }
  });

  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...Object.fromEntries(
      [12, 13, 14, 15, 16].map((pull, power) => [pull, [priceOf(2 ** power), 0]]),
    ),
    ...{ 28: [priceOf(512), 0], 29: [priceOf(1024), 0] },
    none: priceOf(32 + 64 + 128 + 256 + 2048),
  });
  const known = shown.deliveries.filter(
    ({ delivery }) =>
      Number(delivery) >= 10 && Number(delivery) < 30 && ![20, 21].includes(Number(delivery)),
  );
  assert.deepEqual(
    known.map(({ delivery, state, process }) => [delivery, state, process.startToMergeSeconds]),
    // Only where main stood still, what landed is what was tested. The time runs until somebody merged.
    [
      ['12', 'not_checked', 560],
      ['13', 'checked', 560],
      ['14', 'not_checked', 560],
      ['15', 'not_checked', 560],
      ['16', 'checked', 560],
      ['28', 'checked', 560],
      ['29', 'checked', 560],
    ],
  );
  // The commits of the rebase are parts of their change. The number in their words is an issue.
  const names = shown.deliveries.map(({ delivery }) => delivery);
  assert.deepEqual([names.includes('816'), names.includes('16')], [false, true]);
});

for (const [what, name] of [
  ['the gate refused', 'decided'],
  ['somebody fetched while it was open', 'fetched'],
] as const)
  test(`a head that ${what} is not the one that landed`, async (t) => {
    const { at, main, session, says, change, writes, mark, squash, ...hand } = byHand(t);
    const { decided, fetched, report } = hand;
    // The lower branch goes on after that head, and the upper one stands on its last commit.
    const lower = change('lower', at('10:00'), main());
    await mark(lower, '10:01', session(1));
    if (name === 'decided') decided(10, lower, '10:02', 'red');
    else fetched(10, lower);
    commit(lower, at('10:03'), 'second.txt', 'More of the lower change');
    await mark(lower, '10:04', session(1));
    const upper = change('upper', at('10:06'), 'lower');
    await mark(upper, '10:07', session(2));
    squash(writes('others', '10:08', 'others.txt', 'Others'), at('10:08'), 40);
    const edited = writes('edited', '10:09', 'lower.txt', 'Change lower');
    commit(edited, at('10:09'), 'second.txt', 'More of the lower change');
    squash(edited, at('10:10'), 10);
    squash(upper, at('10:12'), 11);
    says(session(1), { '10:00': 1, '10:03': 2 });
    says(session(2), { '10:06': 4 });

    // The commit after that head may have been in either landing, so it is in none, and both say so.
    const open = await report();
    assert.deepEqual(costsOf(open), {
      ...{ 10: [priceOf(1), 0], 11: [priceOf(4), 0], none: priceOf(2) },
    });
    assert.deepEqual(doubted(open), ['10', '11']);
    fetched(10, lower);
    const known = await report();
    assert.deepEqual(costsOf(known), { 10: [priceOf(3), 0], 11: [priceOf(4), 0], none: 0 });
    assert.deepEqual(doubted(known), []);
  });

test('a fetched head gives the lower branch its later commits, also when the upper one lands as it is', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, merge, fetched, costs } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:02'), 'lower');
  await mark(upper, '10:03', session(2));
  commit(lower, at('10:04'), 'second.txt', 'More of the lower change');
  await mark(lower, '10:05', session(1));
  squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
  const edited = writes('edited', '10:07', 'lower.txt', 'Change lower');
  commit(edited, at('10:07'), 'second.txt', 'More of the lower change');
  squash(edited, at('10:08'), 10);
  fetched(10, lower);
  merge(upper, at('10:10'), 11);
  says(session(1), { '10:00': 1, '10:04': 8 });
  says(session(2), { '10:02': 2 });
  assert.deepEqual(await costs(), { 10: [priceOf(9), 0], 11: [priceOf(2), 0], none: 0 });
});

test('a number that the history of a fork had already does not take the own change of that number', async (t) => {
  const { repository, at, main, session, says, change, writes, mark, squash, ...hand } = byHand(t);
  const imported = writes('imported', '05:00', 'imported.txt', 'Imported');
  hand.merge(imported, at('05:01'), 12);
  const own = change('own', at('10:00'), main());
  await mark(own, '10:01', session(1));
  squash(writes('others', '10:02', 'others.txt', 'Others'), at('10:02'), 40);
  hand.landed('Bring it (#12)', '10:03', git(own, null, 'rev-parse', 'HEAD'));
  says(session(1), { '10:00': 1 });
  assert.deepEqual(await hand.costs(), { none: priceOf(1) });

  // What the page shows, for a number of an issue as well. Git takes what is there.
  const github = join(dirname(repository), 'github');
  git(repository, null, 'clone', '--quiet', '--bare', repository, github);
  git(github, null, 'update-ref', 'refs/pull/12/head', git(own, null, 'rev-parse', 'HEAD'));
  const heads = [57, 12].map((number) => `refs/pull/${number}/head*:refs/pull/${number}/head*`);
  git(repository, null, 'fetch', '--quiet', github, ...heads);
  assert.deepEqual(await hand.costs(), { 12: [priceOf(1), 0], none: 0 });
});

test('work that landed without the name of a pull request does not go to the next change of its session', async (t) => {
  const { at, main, session, says, change, mark, squash, landed, report, missing } = byHand(t);
  // Somebody merged it with a title of their own, so only main holds the marked commit.
  const unnamed = change('unnamed', at('10:00'), main());
  await mark(unnamed, '10:01', session(1));
  const next = change('next', at('10:03'), main());
  const head = git(unnamed, null, 'rev-parse', 'HEAD');
  landed('Bring it', '10:04', head, head);
  await mark(next, '10:05', session(1));
  squash(next, at('10:06'), 12);
  // A commit that somebody put on main directly says nothing about the work before it.
  const plain = change('plain', at('10:10'), main());
  await mark(plain, '10:11', session(2));
  landed('Write a note', '10:12', git(plain, null, 'rev-parse', 'HEAD'));
  const last = change('last', at('10:20'), main());
  await mark(last, '10:21', session(2));
  squash(last, at('10:22'), 13);
  says(session(1), { '10:00': 1, '10:03': 2 });
  says(session(2), { '10:10': 4, '10:20': 8 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 12: [priceOf(2), 0], 13: [priceOf(8), 0], none: priceOf(1 + 4) },
  });
  assert.equal(await missing(), true);
});

for (const how of [
  'on main itself',
  'on a branch that main took as it was',
  'after the next branch had begun',
])
  test(`a commit that a session pushes to main itself, ${how}, gives nothing to its next change`, async (t) => {
    const {
      repository,
      at,
      main,
      session,
      says,
      change,
      writes,
      mark,
      squash,
      landed,
      fetched,
      report,
    } = byHand(t);
    const push = (head: string) =>
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    let next = how.startsWith('after') ? change('next', at('10:00'), main()) : null;
    if (how === 'on main itself') {
      git(repository, null, 'reset', '--quiet', '--hard', main());
      const fix = commit(repository, at('10:02'), 'fix.txt', 'A small fix');
      await mark(repository, '10:03', session(1));
      push(fix);
    } else {
      const fix = change('pushed', at('10:02'), main());
      await mark(fix, '10:03', session(1));
      push(git(fix, null, 'rev-parse', 'HEAD'));
    }
    next ??= change('next', at('10:05'), main());
    commit(next, at('10:06'), 'more.txt', 'More');
    await mark(next, '10:07', session(1));
    squash(writes('others', '10:08', 'others.txt', 'Others'), at('10:08'), 40);
    landed('Bring it (#37)', '10:09', 'next');
    fetched(37, next);
    // The answer before the push and the one after it came after the commit on which the next branch stands.
    says(session(1), { '10:01': 4, '10:03': 1, '10:06': 2 });
    assert.deepEqual(costsOf(await report()), { 37: [priceOf(2), 0], none: priceOf(4 + 1) });
  });

// Where main moves only after the session began to read, nobody can say what it read before.
for (const [where, moved] of [
  ['the landing of a colleague whose head nobody fetched', false],
  ['the landing of a colleague whose head was fetched', false],
  ['the landing of a colleague at that moment', true],
  ['its own fresh worktree', false],
  ['its own fresh worktree, which is gone by now', false],
  ['a commit that stood in the folder before', false],
  ['a commit that the same person made in another folder by then', true],
] as const)
  test(`a session that begins on ${where} ${moved ? 'says that a part may be missing' : 'keeps what it read for its change'}`, async (t) => {
    const { repository, at, main, session, says, change, writes, mark, squash, ...hand } =
      byHand(t);
    const { fetched, remove, landed, report } = hand;
    const push = (head: string) =>
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    let folder = repository;
    let next: string | undefined;
    if (where.endsWith('that moment')) {
      // GitHub puts the commit there for whoever presses the button.
      const theirs = writes('theirs', '09:50', 'theirs.txt', 'Theirs');
      squash(theirs, at('10:01'), 40);
      const words = `${git(repository, null, 'cat-file', 'commit', main())}\n`;
      const by = words.replace(/^committer .*>/mu, 'committer GitHub <noreply@github.com>');
      const input = ['hash-object', '-t', 'commit', '-w', '--stdin'];
      push(execFileSync(testGit, input, { cwd: repository, input: by, encoding: 'utf8' }).trim());
      git(repository, at('10:01'), 'reset', '--quiet', '--hard', main());
    } else if (where.startsWith('the landing')) {
      const theirs = writes('theirs', '09:50', 'theirs.txt', 'Theirs');
      squash(theirs, at('09:51'), 40);
      if (where.endsWith('was fetched')) fetched(40, theirs);
      git(repository, at('09:59'), 'reset', '--quiet', '--hard', main());
    } else if (where.startsWith('its own')) {
      next = join(dirname(repository), 'next');
      const add = ['worktree', 'add', '--quiet', '-b', 'next', next, main()];
      git(repository, at('10:01'), ...add);
      folder = next;
    } else {
      git(repository, at('09:50'), 'reset', '--quiet', '--hard', main());
      if (where.endsWith('before')) push(commit(repository, at('09:52'), 'b.txt', 'B'));
      else {
        push(git(writes('mine', '10:01', 'b.txt', 'B'), null, 'rev-parse', 'HEAD'));
        git(repository, at('10:01'), 'reset', '--quiet', '--hard', main());
      }
    }
    await mark(folder, '10:02', session(1));
    next ??= change('next', at('10:03'), main());
    commit(next, at('10:04'), 'more.txt', 'More');
    await mark(next, '10:05', session(1));
    squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 41);
    landed('Bring it (#37)', '10:07', 'next');
    fetched(37, next);
    if (where.endsWith('by now')) remove(next);
    says(session(1), { '10:00': 1, '10:03': 2 });
    const shown = await report();
    const [own, none] = moved ? [2, 1] : [1 + 2, 0];
    assert.deepEqual(costsOf(shown), { 37: [priceOf(own), 0], none: priceOf(none) });
    assert.deepEqual(doubted(shown), moved ? ['37'] : []);
  });

for (const gone of [false, true])
  test(`a session that begins on the branch below its own gives that change nothing${gone ? ', also when the folder is gone' : ''}`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, remove, report } =
      byHand(t);
    const lower = change('lower', at('09:50'), main());
    const upper = join(dirname(repository), 'upper');
    git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
    await mark(upper, '10:02', session(1));
    commit(upper, at('10:04'), 'upper.txt', 'Change upper');
    await mark(upper, '10:05', session(1));
    fetched(20, lower);
    squash(lower, at('10:06'), 20);
    fetched(21, upper);
    squash(upper, at('10:07'), 21);
    if (gone) remove(upper);
    says(session(1), { '10:00': 1, '10:03': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 21: [priceOf(1 + 2), 0], none: 0 });
    // It began on a commit that its folder did not make, so the change says so.
    assert.deepEqual(doubted(shown), ['21']);
  });

test('a session that begins its next change before the last one landed divides its work there', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  const next = join(dirname(repository), 'next');
  git(repository, at('10:02'), 'worktree', 'add', '--quiet', '-b', 'next', next, main());
  await mark(next, '10:03', session(1));
  squash(first, at('10:06'), 20);
  commit(next, at('10:08'), 'next.txt', 'Change next');
  await mark(next, '10:09', session(1));
  fetched(21, next);
  squash(next, at('10:10'), 21);
  says(session(1), { '10:00': 1, '10:04': 2, '10:07': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown), []);
});

test('what a session reads on a branch of its own below the next one is for the next one', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:02'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:04', session(1));
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(20, lower);
  squash(lower, at('10:07'), 20);
  fetched(21, upper);
  squash(upper, at('10:08'), 21);
  says(session(1), { '10:00': 1, '10:03': 2, '10:05': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown), ['21']);
});

test('a second mark on a commit of its own that main took does not divide a session again', async (t) => {
  const { repository, at, main, session, says, change, mark, fetched, squash, report } = byHand(t);
  const first = change('first', at('10:01'), main());
  await mark(first, '10:02', session(1));
  // Somebody pushes the branch to main as it is, and nothing names a pull request.
  const head = git(first, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  git(repository, at('10:03'), 'reset', '--quiet', '--hard', head);
  await mark(repository, '10:05', session(1));
  const next = change('next', at('10:06'), main());
  await mark(next, '10:07', session(1));
  fetched(21, next);
  squash(next, at('10:08'), 21);
  says(session(1), { '10:00': 1, '10:04': 2, '10:06': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 21: [priceOf(2 + 4), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), []);
});

test('a change says so when the next one was built on it only after main had it', async (t) => {
  const { repository, at, main, session, says, change, mark, merge, squash, fetched, report } =
    byHand(t);
  const lower = change('lower', at('09:50'), main());
  await mark(lower, '09:51', session(2));
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  merge(lower, at('10:03'), 20);
  git(upper, at('10:04'), 'reset', '--quiet', '--hard', main());
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(21, upper);
  squash(upper, at('10:07'), 21);
  says(session(1), { '10:00': 1, '10:05': 2 });
  says(session(2), { '09:50': 4 });
  const shown = await report();
  // It can have looked at the lower change, or have begun the upper one there.
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1 + 4), 0], 21: [priceOf(2), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('both changes say so when it shows only later that a session began on the lower one', async (t) => {
  const {
    repository,
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    fetched,
    landed,
    report,
  } = byHand(t);
  const lower = change('lower', at('09:50'), main());
  const first = git(lower, null, 'rev-parse', 'HEAD');
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  fetched(20, lower);
  squash(lower, at('10:03'), 20);
  says(session(1), { '10:00': 1 });
  // Until the session goes on, it can have looked at the lower change.
  const early = await report();
  assert.deepEqual([costsOf(early), doubted(early)], [{ 20: [priceOf(1), 0], none: 0 }, ['20']]);
  squash(writes('others', '10:04', 'others.txt', 'Others'), at('10:04'), 40);
  const onto = git(repository, null, 'rev-parse', `${first}^`);
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  git(
    upper,
    at('10:06'),
    '-c',
    'commit.gpgSign=false',
    'rebase',
    '--quiet',
    '--force-rebase',
    onto,
  );
  await mark(upper, '10:06', session(1));
  landed('Bring it (#21)', '10:07', 'upper');
  fetched(21, upper);
  says(session(1), { '10:00': 1, '10:05': 2 });
  const shown = await report();
  // The journal keeps the first answer.
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('the next change says so when main took the branch below without its number', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, squash, fetched, report } =
    byHand(t);
  const lower = change('lower', at('09:50'), main());
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  landed('Bring it', '10:03', 'lower', git(lower, null, 'rev-parse', 'HEAD'));
  git(upper, at('10:04'), 'reset', '--quiet', '--hard', main());
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(21, upper);
  squash(upper, at('10:07'), 21);
  says(session(1), { '10:00': 1, '10:05': 2 });
  const shown = await report();
  // Main moved at 10:03, so what was read before stays open.
  assert.equal(costsOf(shown).none, priceOf(1));
  assert.deepEqual(doubted(shown), ['21']);
});

test('every change that may have brought a commit says so, until one whose files prove it', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, fetched, remove, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  // It is written anew, and the upper one stands on the new form.
  git(lower, at('10:02'), 'commit', '--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words');
  const upper = change('upper', at('10:03'), 'lower');
  const last = change('last', at('10:04'), 'upper');
  fetched(20, lower);
  fetched(21, upper);
  fetched(22, last);
  // Somebody threw the upper one away and landed something else under its number.
  squash(writes('anew', '10:05', 'anew.txt', 'Written anew'), at('10:05'), 21);
  squash(lower, at('10:06'), 20);
  squash(last, at('10:07'), 22);
  remove(lower);
  says(session(1), { '10:00': 1 });
  const shown = await report();
  assert.equal(costsOf(shown).none, priceOf(1));
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('two changes say that work may be missing when a later record gives it to the other one', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:02'), 'lower');
  await mark(upper, '10:03', session(2));
  squash(writes('others', '10:03', 'others.txt', 'Others'), at('10:03'), 40);
  // The upper one lands first and brings both. Nobody knows its head before the first collection.
  landed('Bring it (#21)', '10:04', 'upper');
  const head = git(lower, null, 'rev-parse', 'HEAD');
  landed('Merge pull request #20 from toy-org/lower', '10:05', 'lower', head);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:02': 2 });
  assert.deepEqual(costsOf(await report()), { 20: [priceOf(1), 0], none: priceOf(2) });
  fetched(21, upper);
  for (let again = 0; again < 2; again += 1) {
    const shown = await report();
    // The journal keeps the first answer, so the work counts for neither.
    assert.deepEqual(costsOf(shown), { 21: [priceOf(2), 0], none: priceOf(1) });
    assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
  }
});

for (const gone of [false, true])
  test(`a change says that work may be missing when its branch went on after the gate and was pushed by hand${gone ? ', its folder gone' : ''}`, async (t) => {
    const { repository, at, main, session, says, change, mark, decided, remove, report } =
      byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    decided(12, branch, '10:02');
    // Another session goes on in the folder, and writes its commit anew.
    commit(branch, at('10:03'), 'more.txt', 'More');
    await mark(branch, '10:04', session(2));
    git(branch, at('10:05'), 'commit', '--amend', '--quiet', '--no-gpg-sign', '-m', 'Better');
    await mark(branch, '10:05', session(2));
    const more = git(branch, null, 'rev-parse', 'HEAD');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', more);
    if (gone) remove(branch);
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:03': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2) });
    assert.deepEqual(doubted(shown), ['12']);
  });

for (const [where, sign] of [
  ['main', false],
  ['a branch that had landed by then', true],
] as const)
  test(`a session that reads in a folder on ${where} and works in another one loses nothing in silence`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, report } =
      byHand(t);
    const old = change('old', at('09:50'), main());
    fetched(21, old);
    squash(old, at('09:55'), 21);
    const reading = join(dirname(repository), 'reading');
    const start = sign ? 'refs/pull/21/head' : main();
    git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, start);
    await mark(reading, '10:02', session(1));
    const next = change('next', at('10:03'), main());
    await mark(next, '10:05', session(1));
    fetched(37, next);
    squash(next, at('10:07'), 37);
    says(session(1), { '10:01': 1, '10:04': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 37: [priceOf(1 + 2), 0], none: 0 });
    assert.deepEqual(doubted(shown), sign ? ['37'] : []);
  });

test('the next change says so when a session marked its own landed change once more', async (t) => {
  const { at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const first = change('first', at('09:50'), main());
  await mark(first, '09:51', session(1));
  fetched(21, first);
  squash(first, at('09:55'), 21);
  await mark(first, '10:02', session(1));
  const next = change('next', at('10:03'), main());
  await mark(next, '10:05', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '09:50': 4, '10:01': 1, '10:04': 2 });
  const shown = await report();
  // It can have closed the first change, or have begun the next one there.
  assert.deepEqual(costsOf(shown), {
    ...{ 21: [priceOf(4), 0], 37: [priceOf(2), 0], none: priceOf(1) },
  });
  assert.deepEqual(doubted(shown), ['37']);
});

test('a session that looks at two branches of somebody else counts for each of them', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const lower = change('lower', at('09:50'), main());
  const upper = change('upper', at('09:52'), 'lower');
  const reading = join(dirname(repository), 'reading');
  git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, 'lower');
  await mark(reading, '10:02', session(1));
  git(reading, at('10:03'), 'checkout', '--quiet', '--detach', 'upper');
  await mark(reading, '10:05', session(1));
  fetched(20, lower);
  squash(lower, at('10:07'), 20);
  fetched(21, upper);
  squash(upper, at('10:08'), 21);
  says(session(1), { '10:01': 1, '10:04': 2 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
});

test('the mark of a commit hook shows whose commit it is, also when the folder is gone', async (t) => {
  const {
    world,
    repository,
    at,
    main,
    session,
    says,
    change,
    mark,
    squash,
    fetched,
    remove,
    report,
  } = byHand(t);
  const pushed = change('pushed', at('10:01'), main());
  await mark(pushed, '10:01', session(1));
  // The hook writes the first form of a mark, without anything but the commit.
  const { sessionMarks } = placesOf(world.home);
  const [name] = readdirSync(sessionMarks) as [string];
  const written = JSON.parse(readFileSync(join(sessionMarks, name), 'utf8'));
  const { project: _project, role: _role, pullRequest: _number, made: _made, ...first } = written;
  writeFileSync(join(sessionMarks, name), JSON.stringify({ ...first, schemaVersion: 1 }));
  const head = git(pushed, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  remove(pushed);
  // The next branch had begun before the push, so nothing else keeps the work apart.
  const next = change('next', at('10:03'), `${head}^`);
  await mark(next, '10:05', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '10:00': 1, '10:04': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 37: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), []);
});

for (const [what, lands] of [
  ['stays open', null],
  ['lands two minutes after it', '10:09'],
] as const)
  test(`a change says that its beginning is borrowed when the branch its session read on ${what}`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, report } =
      byHand(t);
    const theirs = change('theirs', at('09:50'), main());
    fetched(21, theirs);
    const reading = join(dirname(repository), 'reading');
    git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, 'theirs');
    await mark(reading, '10:02', session(1));
    const next = change('next', at('10:03'), main());
    await mark(next, '10:05', session(1));
    fetched(37, next);
    squash(next, at('10:07'), 37);
    if (lands) squash(theirs, at(lands), 21);
    // Whatever the session reaches after that says so as well.
    const last = change('last', at('10:10'), main());
    await mark(last, '10:12', session(1));
    fetched(38, last);
    squash(last, at('10:13'), 38);
    says(session(1), { '10:01': 1, '10:04': 2, '10:11': 4 });
    const shown = await report();
    // Nobody can say for which of them it read.
    assert.deepEqual(costsOf(shown), {
      ...(lands ? { 21: [priceOf(1), 0] } : {}),
      ...{ 37: [priceOf(2), 0], 38: [priceOf(4), 0], none: lands ? 0 : priceOf(1) },
    });
    assert.deepEqual(doubted(shown).toSorted(), [...(lands ? ['21'] : []), '37', '38']);
  });

test('a session is not taken for another one that made a commit in the same folder', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const fix = commit(repository, at('10:02'), 'fix.txt', 'A small fix');
  await mark(repository, '10:02', session(2));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  await mark(repository, '10:04', session(1));
  const next = change('next', at('10:05'), `${fix}^`);
  await mark(next, '10:06', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '10:01': 1, '10:05': 2 });
  says(session(2), { '10:01': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 37: [priceOf(1 + 2), 0], none: priceOf(4) });
  // Both work for one person, so nothing proves whose commit it is.
  assert.deepEqual(doubted(shown), ['37']);
});

test('a number that a commit on main names itself, or a session after the landing, gives nothing away', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, landed, report, world } =
    byHand(t);
  // The number in the words is that of an issue.
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const fix = commit(repository, at('10:01'), 'fix.txt', 'Fix the total (#7)');
  await mark(repository, '10:02', session(1));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  const next = change('next', at('10:04'), main());
  await mark(next, '10:05', session(1));
  squash(next, at('10:06'), 37);
  // A session that steers names a change that has landed, and then the next one.
  const steer = async (minute: string, pull: number) => {
    const before = process.cwd();
    process.chdir(repository);
    const exit = await run(
      ['observe', 'session', '--role', 'architect', '--pull-request', `${pull}`],
      {
        ...world.host,
        environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session(2) },
        now: () => new Date(`2030-01-02T${minute}:30Z`),
      },
    );
    process.chdir(before);
    assert.equal(exit, EXIT.passed);
  };
  await steer('10:08', 37);
  await steer('10:11', 38);
  landed(
    'Bring another (#38)',
    '10:12',
    git(change('other', at('10:09'), main()), null, 'rev-parse', 'HEAD'),
  );
  says(session(1), { '10:00': 1, '10:03': 2 });
  says(session(2), { '10:07': 4, '10:10': 8 });
  const shown = await report();
  assert.deepEqual(costsOf(shown).none, priceOf(1 + 4));
  const parts = shown.deliveries.flatMap(({ delivery, costByPart: { worker, architect } }) =>
    worker?.valued || architect?.valued
      ? [[delivery, worker?.maxUsd ?? null, architect?.maxUsd ?? null]]
      : [],
  );
  assert.deepEqual(
    parts.map(([delivery, ...costs]) => [delivery, ...costs.map((usd) => usd && Number(usd))]),
    [
      ['37', priceOf(2), null],
      ['38', null, priceOf(8)],
    ],
  );
});

test('a delivery of a branch that had merged main says nothing about the change that main held', async (t) => {
  const { repository, at, main, session, says, change, mark, decided, fetched, report } = byHand(t);
  // A session pushes a commit to main, and the decision of the next change stands on it.
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  const fix = commit(repository, at('10:03'), 'fix.txt', 'A small fix');
  await mark(repository, '10:04', session(1));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  const merging = ['-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main()];
  git(branch, at('10:05'), ...merging);
  await mark(branch, '10:06', session(1));
  decided(12, branch, '10:07');
  const head = git(branch, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  says(session(1), { '09:59': 1, '10:02': 2, '10:05': 4 });
  const delivered = { 12: [priceOf(1 + 4), 0] };
  const seconds = ({ deliveries }: ObservationReport) =>
    deliveries.find(({ delivery }) => delivery === '12')!.process.startToMergeSeconds;
  const first = await report();
  assert.deepEqual(costsOf(first), { ...delivered, none: priceOf(2) });
  // Another branch merges this state of main and is pushed as it is. Its merge is no landing of the first,
  // and the head of the first is on main through it, which says nothing either.
  const other = change('other', at('10:02'), fix);
  await mark(other, '10:08', session(2));
  git(other, at('10:09'), ...merging.slice(0, -1), main());
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  fetched(12, branch);
  says(session(2), { '10:07': 8 });
  const second = await report();
  assert.deepEqual(costsOf(second), { ...delivered, none: priceOf(2 + 8) });
  // From the first question at 09:58:40 to the decision at 10:07. After the push the first parents of main lead
  // along the other branch, so the landing is not seen any more. The merge of that branch is not taken for it.
  assert.deepEqual([seconds(first), seconds(second)], [500, null]);
});

test('a head that main holds through the change above it does not explain a landing that a colleague wrote', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, decided, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(12, lower, '10:02', 'red');
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  squash(writes('anew', '10:05', 'anew.txt', 'Written anew'), at('10:05'), 12);
  const head = git(upper, null, 'rev-parse', 'HEAD');
  landed('Merge pull request #13 from toy-org/upper', '10:06', head, head);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], 13: [priceOf(2), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['12']);
});

test('a head that landed later than another change brought it divides like any other commit', async (t) => {
  const { at, main, session, says, change, mark, landed, fetched, report } = byHand(t);
  // The upper branch lands first, under a title of its own, and the lower one goes on.
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  fetched(11, lower);
  const upper = change('upper', at('10:02'), 'lower');
  const head = git(upper, null, 'rev-parse', 'HEAD');
  landed('Bring it', '10:03', head, head);
  const next = change('next', at('10:05'), main());
  await mark(next, '10:06', session(1));
  landed('Bring the next (#13)', '10:07', 'next');
  commit(lower, at('10:08'), 'more.txt', 'More');
  landed('Bring the lower one (#11)', '10:09', 'lower');
  says(session(1), { '10:00': 1, '10:04': 2 });
  assert.deepEqual(costsOf(await report()), { 13: [priceOf(2), 0], none: priceOf(1) });
});

test('a session that begins on a landing keeps what it read there for its change', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, decided, report } = byHand(t);
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  decided(21, first, '10:02');
  const head = git(first, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  git(repository, null, 'reset', '--quiet', '--hard', head);
  await mark(repository, '10:04', session(2));
  const second = change('second', at('10:05'), main());
  await mark(second, '10:06', session(2));
  squash(second, at('10:07'), 22);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2, '10:05': 4 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 21: [priceOf(1), 0], 22: [priceOf(2 + 4), 0], none: 0 },
  });
});

test('a change says so when only a head of it is known that did not land', async (t) => {
  const {
    world,
    repository,
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    decided,
    remove,
    report,
  } = byHand(t);
  const thrown = change('thrown', at('10:00'), main());
  await mark(thrown, '10:01', session(1));
  decided(40, thrown, '10:02', 'red');
  remove(thrown);
  // A colleague wrote the change anew, in a clone of their own.
  squash(writes('anew', '10:04', 'anew.txt', 'Written anew'), at('10:05'), 40);
  says(session(1), { '10:00': 1 });
  const observation = join(world.home, '.temrax');
  const memory = () => world.listing(observation).filter((name) => name.endsWith('squashes.json'));
  const state = () => [world.listing(repository), git(repository, null, 'for-each-ref')];
  const before = state();
  // In a clone whose history was cut off Git can answer otherwise, so nothing is remembered there.
  const shallow = join(repository, '.git', 'shallow');
  writeFileSync(shallow, `${git(repository, null, 'rev-list', '--max-parents=0', 'HEAD')}\n`);
  assert.deepEqual([doubted(await report()), memory()], [['40'], []]);
  rmSync(shallow);
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 40: [priceOf(1), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['40']);
  // A second collection sees the work in its place and still says so.
  assert.deepEqual(doubted(await report()), ['40']);
  // Git worked out a squash for that. The repository has nothing of it.
  assert.deepEqual(state(), before);
  // The answer is remembered, so the next collection takes it from there, whatever it says.
  const [file] = memory() as [string];
  const remembered = JSON.parse(readFileSync(join(observation, file), 'utf8'));
  const landed = git(repository, null, 'rev-parse', `${main()}^{tree}`);
  for (const squash of Object.keys(remembered.trees)) remembered.trees[squash] = landed;
  writeFileSync(join(observation, file), JSON.stringify(remembered));
  assert.deepEqual(doubted(await report()), []);
});

test('the sign of an older head stays when main gets its commits through a landing without a name', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  fetched(12, branch);
  squash(writes('anew', '10:02', 'anew.txt', 'Written anew'), at('10:03'), 12);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 12: [priceOf(1), 0], none: 0 }, ['12']];
  assert.deepEqual(await signs(), expected);
  // Somebody goes on with the branch and merges it under a title of their own.
  commit(branch, at('10:04'), 'more.txt', 'More');
  const head = git(branch, null, 'rev-parse', 'HEAD');
  landed('Bring it', '10:05', head, head);
  assert.deepEqual(await signs(), expected);
});

for (const pushed of [true, false])
  test(`a commit that was written anew does not count for the next change of its branch, ${pushed ? 'pushed by hand' : 'landed without its number'}`, async (t) => {
    const {
      repository,
      at,
      main,
      session,
      says,
      change,
      writes,
      mark,
      squash,
      landed,
      fetched,
      report,
    } = byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    git(
      branch,
      at('10:02'),
      'commit',
      '--amend',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      'In better words',
    );
    const head = git(branch, null, 'rev-parse', 'HEAD');
    if (pushed) git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    else {
      squash(writes('others', '10:03', 'others.txt', 'Others'), at('10:03'), 40);
      landed('Bring it', '10:04', 'branch');
    }
    // The branch goes on under a new number.
    commit(branch, at('10:06'), 'more.txt', 'More');
    await mark(branch, '10:07', session(2));
    landed('Bring more (#16)', '10:08', 'branch');
    fetched(16, branch);
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:06': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 16: [priceOf(2), 0], none: priceOf(1) });
  });

test('a change that got its work by equal files says so when its head turns out to be another one', async (t) => {
  const { at, main, session, says, writes, mark, squash, fetched, report } = byHand(t);
  const mine = writes('mine', '10:00', 'same.txt', 'Same');
  await mark(mine, '10:01', session(1));
  const theirs = writes('theirs', '10:02', 'same.txt', 'Same');
  squash(theirs, at('10:03'), 11);
  says(session(1), { '10:00': 1 });
  const early = await report();
  assert.deepEqual([costsOf(early), doubted(early)], [{ 11: [priceOf(1), 0], none: 0 }, []]);
  fetched(11, theirs);
  const shown = await report();
  // The journal keeps the first answer.
  assert.deepEqual([costsOf(shown), doubted(shown)], [{ 11: [priceOf(1), 0], none: 0 }, ['11']]);
  assert.ok(main());
});

test('the next change says so when a push by hand hides the tip on which the session began', async (t) => {
  const { repository, at, main, session, says, change, writes, mark, squash, fetched, report } =
    byHand(t);
  const other = change('other', at('09:50'), main());
  squash(writes('theirs', '09:51', 'theirs.txt', 'Theirs'), at('09:51'), 40);
  git(repository, at('09:52'), 'reset', '--quiet', '--hard', main());
  await mark(repository, '10:01', session(1));
  git(other, at('10:02'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const next = change('next', at('10:03'), main());
  await mark(next, '10:04', session(1));
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  fetched(41, next);
  squash(next, at('10:05'), 41);
  says(session(1), { '10:00': 1, '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 41: [priceOf(1 + 2), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['41']);
});

test('a merge keeps its number when the gate looked at the same commit for the branch above', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    merge,
    squash,
    landed,
    decided,
    fetched,
    report,
  } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  // The branch above has no commit of its own yet.
  decided(21, lower, '10:02', 'red');
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  merge(lower, at('10:05'), 20);
  squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
  landed('Bring it (#21)', '10:07', 'upper');
  fetched(21, upper);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
  // Both numbers have that head in a record, so neither of them is certain.
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('the sign of an older head stays when a push by hand hides the landing', async (t) => {
  const { repository, at, main, session, says, change, writes, mark, squash, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  fetched(12, branch);
  const other = change('other', at('10:01'), main());
  squash(writes('anew', '10:02', 'anew.txt', 'Written anew'), at('10:03'), 12);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 12: [priceOf(1), 0], none: 0 }, ['12']];
  assert.deepEqual(await signs(), expected);
  // The first parents of main lead along the other branch from now on.
  git(other, at('10:05'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  assert.deepEqual(await signs(), expected);
});

test('the sign of an older head stays when the folder that showed the way is gone', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, fetched, remove, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
  git(branch, at('10:02'), 'commit', ...words);
  fetched(40, branch);
  squash(writes('anew', '10:04', 'anew.txt', 'Written anew'), at('10:05'), 40);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 40: [priceOf(1), 0], none: 0 }, ['40']];
  assert.deepEqual(await signs(), expected);
  remove(branch);
  assert.deepEqual(await signs(), expected);
});

test('a landing that names no pull request leaves the commits of a branch above it open', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, report, ...hand } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:05'), 'lower');
  await mark(upper, '10:06', session(2));
  // The lower branch was squashed under another title after main had moved.
  squash(writes('others', '10:07', 'others.txt', 'Others'), at('10:07'), 40);
  hand.landed('Bring it', '10:08', 'lower');
  hand.landed('Bring the upper one (#11)', '10:12', 'upper');
  hand.fetched(11, upper);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:05': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 11: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), ['11']);
});

test('the changes before a delivery whose branch had merged main stay on the main line', async (t) => {
  const { repository, at, main, session, says, change, mark, merge, decided, report } = byHand(t);
  const deliver = (pull: number, folder: string, minute: string) => {
    decided(pull, folder, minute);
    const head = git(folder, null, 'rev-parse', 'HEAD');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  };
  const upper = change('upper', at('10:00'), main());
  // The gate let this commit through for a pull request of its own, and only the next one landed it.
  await mark(upper, '10:01', session(1));
  decided(20, upper, '10:01');
  const first = change('first', at('10:02'), main());
  await mark(first, '10:03', session(2));
  deliver(21, first, '10:04');
  const second = change('second', at('10:05'), main());
  await mark(second, '10:06', session(3));
  merge(second, at('10:07'), 22);
  git(upper, at('10:08'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const head = commit(upper, at('10:09'), 'more.txt', 'Mention the wrong total (#8)');
  await mark(upper, '10:10', session(1));
  deliver(23, upper, '10:11');
  assert.equal(main(), head);
  says(session(1), { '10:00': 1, '10:09': 2 });
  says(session(2), { '10:02': 4 });
  says(session(3), { '10:05': 8 });
  // Nobody collected before. The first parents of main lead along the last branch now.
  const shown = await report();
  assert.deepEqual(
    shown.deliveries.map(({ delivery }) => delivery).filter((delivery) => delivery !== '8'),
    ['21', '22', '23'],
  );
  assert.deepEqual(costsOf(shown), {
    21: [priceOf(4), 0],
    22: [priceOf(8), 0],
    23: [priceOf(1 + 2), 0],
    none: 0,
  });
});

for (const gone of [false, true])
  test(`a commit that was written anew before the landing counts ${gone ? 'nowhere without its folder, and the change says so' : 'through its folder'}`, async (t) => {
    const { at, main, session, says, change, mark, squash, decided, remove, report } = byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    put(join(branch, 'forgotten.txt'), 'Forgotten\n');
    git(branch, null, 'add', '--', 'forgotten.txt');
    const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
    git(branch, at('10:02'), 'commit', ...words);
    decided(12, branch, '10:03');
    squash(branch, at('10:04'), 12);
    if (gone) remove(branch);
    says(session(1), { '10:00': 1 });
    const shown = await report();
    assert.deepEqual(
      costsOf(shown),
      gone ? { none: priceOf(1) } : { 12: [priceOf(1), 0], none: 0 },
    );
    assert.deepEqual(doubted(shown), gone ? ['12'] : []);
    if (gone) return;
    // What was placed once stays so, also when nothing shows any more how.
    remove(branch);
    const again = await report();
    assert.deepEqual([costsOf(again), doubted(again)], [costsOf(shown), []]);
  });

test('a change says that work may be missing when the branch went on after the head that is known', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    landed,
    decided,
    report,
    ...hand
  } = byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  decided(12, branch, '10:02');
  // Another branch goes on from the head of a pull request that landed exactly so.
  const other = change('other', at('10:03'), main());
  await mark(other, '10:04', session(2));
  decided(13, other, '10:05');
  const above = change('above', at('10:06'), 'other');
  await mark(above, '10:07', session(3));
  commit(branch, at('10:08'), 'more.txt', 'More');
  await mark(branch, '10:09', session(1));
  squash(writes('others', '10:10', 'others.txt', 'Others'), at('10:10'), 40);
  landed('Bring it (#12)', '10:11', 'branch');
  landed('Bring the other (#13)', '10:12', 'other');
  says(session(1), { '10:00': 1, '10:08': 2 });
  says(session(2), { '10:03': 4 });
  says(session(3), { '10:06': 8 });
  const open = await report();
  const known = { 12: [priceOf(1), 0], 13: [priceOf(4), 0] };
  assert.deepEqual(costsOf(open), { ...known, none: priceOf(2 + 8) });
  assert.deepEqual(doubted(open), ['12']);
  assert.equal(await hand.missing(), false);
  hand.fetched(12, branch);
  const shown = await report();
  assert.deepEqual(costsOf(shown), { ...known, 12: [priceOf(3), 0], none: priceOf(8) });
  assert.deepEqual(doubted(shown), []);
});

test('a landing that changed nothing proves nobody, and one under an older base is no rebase', async (t) => {
  const { at, main, session, says, change, mark, landed, decided, report, repository } = byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  landed('Bring it', '10:02', 'branch');
  landed('Bring it again (#12)', '10:03', 'branch');
  // The gate lets both through on the same main. The lower one lands as it is, then the upper one anew.
  const lower = change('lower', at('10:10'), main());
  await mark(lower, '10:11', session(2));
  const upper = change('upper', at('10:12'), 'lower');
  await mark(upper, '10:13', session(3));
  decided(21, upper, '10:14');
  decided(20, lower, '10:15');
  const head = git(lower, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  landed('Change upper', '10:17', 'upper');
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:10': 2 });
  says(session(3), { '10:12': 4 });
  assert.deepEqual(costsOf(await report()), { 20: [priceOf(2), 0], none: priceOf(1 + 4) });
});

for (const [form, words] of [
  ['stands on it', []],
  ['stands on another form of it', ['--amend', '--quiet', '--no-gpg-sign', '-m', 'New']],
] as const)
  test(`a change says that work may be missing when its folder is gone and the later commit ${form}`, async (t) => {
    const { at, main, session, says, change, writes, mark, squash, landed, decided, ...hand } =
      byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    decided(12, branch, '10:02');
    if (words.length > 0) git(branch, at('10:03'), 'commit', ...words);
    commit(branch, at('10:04'), 'more.txt', 'More');
    await mark(branch, '10:05', session(1));
    squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
    landed('Bring it (#12)', '10:07', 'branch');
    const head = git(branch, null, 'rev-parse', 'HEAD');
    hand.remove(branch);
    says(session(1), { '10:00': 1, '10:04': 2 });
    const shown = await hand.report();
    assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2) });
    assert.deepEqual(doubted(shown), ['12']);
    // Somebody fetches the head.
    git(hand.repository, null, 'update-ref', 'refs/pull/12/head', head);
    const known = await hand.report();
    assert.deepEqual(costsOf(known), { 12: [priceOf(1 + 2), 0], none: 0 });
    assert.deepEqual(doubted(known), []);
  });

test('a change says that work may be missing when main holds only another form of it, without a name', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  // Another branch took the first form of the commit, then the branch was written anew.
  const other = change('other', at('10:02'), 'branch');
  const old = git(other, null, 'rev-parse', 'HEAD');
  git(
    branch,
    at('10:03'),
    'commit',
    '--amend',
    '--quiet',
    '--no-gpg-sign',
    '-m',
    'In better words',
  );
  commit(branch, at('10:04'), 'more.txt', 'More');
  await mark(branch, '10:05', session(2));
  squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
  landed('Bring it (#12)', '10:07', 'branch');
  landed('Bring the other', '10:08', old, old);
  fetched(12, branch);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:04': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), ['12']);
});

for (const named of [true, false])
  test(`a commit that two landings brought in two forms counts for neither, the first ${named ? 'with' : 'without'} a name`, async (t) => {
    const { at, main, session, says, change, mark, landed, fetched, remove, report } = byHand(t);
    const lower = change('lower', at('10:00'), main());
    await mark(lower, '10:01', session(1));
    const upper = change('upper', at('10:02'), 'lower');
    await mark(upper, '10:03', session(2));
    // The upper branch keeps the first form of the commit.
    const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
    git(lower, at('10:04'), 'commit', ...words);
    const head = git(lower, null, 'rev-parse', 'HEAD');
    if (named) landed('Bring the lower one (#10)', '10:05', head);
    else landed('Bring it', '10:05', head, head);
    if (named) fetched(10, lower);
    remove(lower);
    landed('Bring the upper one (#11)', '10:06', 'upper');
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:02': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 11: [priceOf(2), 0], none: priceOf(1) });
    assert.deepEqual(doubted(shown), named ? ['10', '11'] : ['11']);
  });

test('a session counts however large its file is', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  const now = () => new Date('2030-01-02T03:00:11Z');
  await markCaller({ ...world.host, environment, now }, [
    ...['verify', 'run', '--repository', worktree],
  ]);
  const file = sessionElsewhere(world, { '02:50': 100_000 });
  const picture = JSON.stringify({ type: 'example-picture', data: 'x'.repeat(1024 * 1024) });
  writeFileSync(file, `${picture}\n`.repeat(65) + readFileSync(file, 'utf8'));
  const { sentence } = await typed(t, world, repository);
  assert.match(sentence!, /0\.05/u);
});

test('a session names its role, and the answer says when no client session called', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const name = async (environment: Record<string, string>, ...args: string[]) => {
    const host = { ...world.host, environment: { ...world.host.environment, ...environment } };
    const exit = await run(['observe', 'session', '--repository', repository, ...args], host);
    const { session, refusal, hint } = JSON.parse(world.lines.at(-1)!);
    // Only a note that failed says what to do about it: this very command, and nothing wider.
    const again = /outside the sandbox: temrax observe session (.+)$/u.exec(hint ?? '')?.[1];
    assert.equal(again, session === 'not_marked' ? args.join(' ') : undefined);
    return [exit, session ?? refusal];
  };
  const caller = { CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  assert.deepEqual(await name({}, '--role', 'architect'), [EXIT.passed, 'no_session']);
  for (const args of [
    [],
    ['--role', ''],
    ['--role', 'The Architect'],
    ['--role', 'architect', '--pull-request', '21x'],
    ['--role', 'architect', '--pull-request', '0'],
  ])
    assert.deepEqual(await name(caller, ...args), [EXIT.refused, 'invalid_option']);
  assert.ok(!existsSync(placesOf(world.home).sessionMarks));
  // Any role of the project's own matrix is a name.
  assert.deepEqual(await name(caller, '--role', 'implementer-risk'), [EXIT.passed, 'marked']);
  const { sessionMarks } = placesOf(world.home);
  assert.equal(readdirSync(sessionMarks).length, 1);
  // A store that cannot be written fails neither this command nor the one of a work job.
  rmSync(sessionMarks, { recursive: true });
  put(sessionMarks, 'A file in place of the folder');
  assert.deepEqual(await name(caller, '--role', 'architect'), [EXIT.passed, 'not_marked']);
  const numbered = ['--role', 'architect', '--pull-request', '21'];
  assert.deepEqual(await name(caller, ...numbered), [EXIT.passed, 'not_marked']);
  markJob(world.host, randomUUID(), 'work-codex');
  assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
});

test('planning counts for the pull request it names, in a session of its own or before the building', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const on = (minute: string, session: string) => ({
    ...world.host,
    environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session },
    now: () => new Date(`2030-01-02T${minute}:30Z`),
  });
  // The first line and the last line of a procedure, and a command that SHIP starts.
  const name = async (minute: string, session: string, folder: string, ...words: string[]) => {
    const argv = ['observe', 'session', '--repository', folder, '--role', ...words];
    assert.equal(await run(argv, on(minute, session)), EXIT.passed);
    assert.equal(JSON.parse(world.lines.at(-1)!).session, 'marked');
  };
  const check = (minute: string, session: string, folder: string) =>
    markCaller(on(minute, session), ['verify', 'run', '--repository', folder]);
  const draft = (branch: string, minute: string) => {
    const at = `2030-01-02T${minute}:00Z`;
    const folder = join(world.root, branch);
    git(repository, at, 'worktree', 'add', '--quiet', '-b', branch, folder, main);
    commit(folder, at, `${branch}.md`, `Describe ${branch}`);
    return folder;
  };
  const land = (folder: string, minute: string, pull: number) => {
    const tree = git(folder, null, 'rev-parse', 'HEAD^{tree}');
    const message = `Land it (#${pull})`;
    const at = `2030-01-02T${minute}:00Z`;
    const landed = git(repository, at, 'commit-tree', tree, '-p', main, '-m', message);
    git(repository, null, 'update-ref', main, landed);
  };
  const [spec, define, ship, both] = ['a', 'b', 'c', 'd'].map(
    (digit) => `1f2e3d4c-0000-4000-8000-00000000000${digit}`,
  ) as [string, string, string, string];

  // SPEC opens the pull request of the plan, stops, and lands it after the owner's yes.
  await name('10:00', spec, repository, 'architect');
  const plan = draft('plan', '10:02');
  await name('10:02', spec, plan, 'architect', '--pull-request', '21');
  await check('10:04', spec, plan);
  land(plan, '10:05', 21);
  // DEFINE opens the draft of the first package in a second session, SHIP builds it in a third.
  await name('10:06', define, repository, 'architect');
  const first = draft('first', '10:08');
  await name('10:08', define, first, 'architect', '--pull-request', '22');
  await name('10:10', ship, first, 'implementer');
  commit(first, '2030-01-02T10:12:00Z', 'first.txt', 'Build first');
  await check('10:12', ship, first);
  land(first, '10:14', 22);
  // One session defines the second package and goes on to build it.
  await name('10:15', both, repository, 'architect');
  const second = draft('second', '10:17');
  await name('10:17', both, second, 'architect', '--pull-request', '23');
  await name('10:19', both, second, 'implementer');
  commit(second, '2030-01-02T10:21:00Z', 'second.txt', 'Build second');
  await check('10:21', both, second);
  land(second, '10:23', 23);

  // Each answer costs a different power of two, so a sum names its answers.
  const unit = 100_000;
  sessionElsewhere(world, { '10:01': unit, '10:04': 2 * unit }, spec);
  sessionElsewhere(world, { '10:07': 4 * unit, '10:09': 8 * unit }, define);
  sessionElsewhere(world, { '10:11': 16 * unit, '10:13': 32 * unit }, ship);
  sessionElsewhere(
    world,
    { '10:16': 64 * unit, '10:18': 128 * unit, '10:20': 256 * unit, '10:22': 512 * unit },
    both,
  );
  const { exit, line } = await typed(t, world, repository);
  assert.equal(exit, EXIT.passed);
  const [store] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const { deliveries, figures }: ObservationReport = JSON.parse(
    readFileSync(line.reportJson, 'utf8'),
  );
  // 100,000 output tokens at 0.50 USD per million.
  const usd = (units: number) => (units * unit * 0.5) / 1e6;
  assert.deepEqual(
    Object.fromEntries(
      deliveries.flatMap(({ delivery, cost, costByPart: { architect, worker } }) =>
        cost.valued
          ? [[delivery, [cost, architect, worker].map((part) => Number(part?.maxUsd ?? 0))]]
          : [],
      ),
    ),
    {
      // Everything, the planning and the building.
      21: [usd(1 + 2), usd(1 + 2), 0],
      22: [usd(4 + 16 + 32), usd(4), usd(16 + 32)],
      23: [usd(64 + 128 + 256 + 512), usd(64 + 128), usd(256 + 512)],
    },
  );
  // What DEFINE said after it had named the draft belongs to no change until it names one again.
  assert.equal(Number(figures.unattributed.maxUsd), usd(8));
});

test('the collection after a delivery fetches the landing, and a missing origin changes nothing', async (t) => {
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
  const collected = async () => {
    assert.equal(await run(command, { ...world.host, github }), EXIT.passed);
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
  const fetched = () => fetchBranch(repository, main, programs, null);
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
  // As a proxy it notes the host that is asked over HTTPS, and lets nobody through.
  const proxied: (string | undefined)[] = [];
  server.on('connect', ({ url }, socket) => {
    proxied.push(url);
    socket.on('error', () => {}).end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  t.after(() => server.close());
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
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo');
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
  t.after(() => delete process.env.HTTPS_PROXY);
  assert.equal(await collected(), 0);
  assert.deepEqual([...new Set(proxied)], []);
  await fetchBranch(repository, main, programs, 'toy-org/toy-repo');
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
  git(repository, null, 'config', '--remove-section', `remote.${GITHUB}toy-org/toy-repo.git`);
  proxied.length = 0;
  assert.equal(await collected(), 0);
  delete process.env.HTTPS_PROXY;
  assert.deepEqual([...new Set(proxied)], ['github.com:443']);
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
  t.after(() => delete process.env.GIT_DIR);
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
  await fetchMain(repository, main, programs, null);
  assert.equal(git(repository, null, 'rev-parse', main), later);
  delete process.env.GIT_DIR;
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

test("an advisor's and a helper's cost belongs to the change, and a later reading adds facts once", async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  const now = () => new Date('2030-01-02T03:00:11Z');
  await markCaller({ ...world.host, environment, now }, [
    ...['verify', 'run', '--repository', worktree],
  ]);
  const unit = 100_000;
  const answers = { '02:50': unit, '02:52': 2 * unit, '02:54': 4 * unit };
  const file = sessionElsewhere(world, answers);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  // The second answer is a helper's. The third asked the advisor, whose answer costs as much.
  const helped = { ...JSON.parse(lines[3]!), isSidechain: true, agentId: 'example-agent' };
  const advised = JSON.parse(lines[5]!);
  const [own] = advised.message.usage.iterations;
  advised.message.usage.iterations = [own, { ...own, type: 'advisor_message', model: MODEL }];
  const text = [...lines.slice(0, 3), JSON.stringify(helped), lines[4], JSON.stringify(advised)];
  writeFileSync(file, text.join('\n') + '\n');

  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const [delivery] = report.deliveries;
    return { line, delivery: delivery!, report };
  };
  const first = await observe();
  assert.equal(
    Number(first.delivery.costByPart.worker?.maxUsd),
    ((1 + 2 + 4 + 4) * unit * 0.5) / 1e6,
  );
  assert.deepEqual(
    first.delivery.process.roles?.map(({ role }) => role),
    ['advisor', 'author', 'helper'],
  );
  // The file now says how each answer was paid, as a newer client writes it.
  const route = { type: 'api-request-route', provider: 'anthropic', credential: 'login' };
  const paid = JSON.stringify({ ...route, sessionId: SESSION_CANARY });
  writeFileSync(file, [paid, ...text].join('\n') + '\n');
  const second = await observe();
  assert.equal(second.line.appended, 4);
  assert.deepEqual(second.delivery, first.delivery);
  assert.deepEqual(second.report.gaps, first.report.gaps);
  assert.equal((await observe()).line.appended, 0);
});

test('a Codex helper works for the change of the thread that started it', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [caller, helper, foreign, reviewer] = [1, 2, 3, 4].map(
    (digit) => `01a2c3d4-0000-7000-8000-00000000000${digit}`,
  );
  const environment = { ...world.host.environment, CODEX_THREAD_ID: caller };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // The threads worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const keep = (thread: string, parent: string | null, task?: string) => {
    const [meta, ...lines] = structuredClone(rollout);
    Object.assign(meta.payload, { id: thread, session_id: thread, cwd: world.root });
    if (task) {
      const source = { subagent: { other: task } };
      Object.assign(meta.payload, { parent_thread_id: parent, source });
    } else if (parent !== null)
      meta.payload.source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
    const text = [meta, ...lines].map((line) => JSON.stringify(line)).join('\n');
    put(
      join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
      text.replaceAll('example-model-b', MODEL).replaceAll('02T04:00', '02T02:00') + '\n',
    );
  };
  keep(caller!, null);
  keep(helper!, caller!);
  // A helper of a thread that did not work here is not read at all.
  keep(foreign!, foreign!.replace('3', '9'));
  // The client's own reviewer names the thread that it judges in another place.
  keep(reviewer!, caller!, 'guardian');
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [
      ['author', 'codex'],
      ['helper', 'codex'],
    ],
  );
  assert.equal(report.figures.unattributed.valued, 0);
  const read = report.run!.sources.find(({ adapter }) => adapter === 'codex-rollout');
  assert.equal(read?.read, 3);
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
  await fetchMain(local, main, { git: gitPath(), gh: undefined }, null);
  assert.ok(!existsSync(ran));
});

test('a mark counts for its own project only, not for a fork with the same commit', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const origin = (owner: string) => `https://github.com/${owner}/toy-repo.git`;
  git(repository, null, 'remote', 'add', 'origin', origin('toy-org'));
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  const clone = (name: string, owner: string) => {
    const folder = join(world.root, name);
    git(world.root, null, 'clone', '--quiet', repository, folder);
    git(folder, null, 'checkout', '--quiet', '--detach', head);
    git(folder, null, 'remote', 'set-url', 'origin', origin(owner));
    return folder;
  };
  const mark = (folder: string, at: string, session = SESSION_CANARY) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session };
    const command = ['verify', 'run', '--repository', folder];
    return markCaller({ ...world.host, environment, now: () => new Date(at) }, command);
  };
  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const source = report.run!.sources.find(({ adapter }) => adapter === 'claude-transcript');
    return [source?.read, report.deliveries[0]!.costByPart.worker!.valued];
  };
  sessionElsewhere(world, { '02:50': 100_000, '02:54': 100_000 });
  const fork = clone('fork', 'another-org');
  await mark(fork, '2030-01-02T02:52:00Z');
  assert.deepEqual(await observe(), [0, 0]);
  // Another one began in the change's own folder and counts for it, until its only mark says that
  // it worked for the fork.
  const visitor = '1f2e3d4c-0000-4000-8000-00000000000f';
  sessionElsewhere(world, { '02:59': 100_000 }, visitor, realpathSync.native(worktree));
  assert.deepEqual(await observe(), [1, 1]);
  await mark(fork, '2030-01-02T02:59:30Z', visitor);
  assert.deepEqual(await observe(), [1, 0]);
  // Another clone of the same repository is the same project. The work before the fork's mark stays out.
  await mark(clone('second', 'Toy-Org'), '2030-01-02T02:56:00Z');
  assert.deepEqual(await observe(), [2, 1]);
});

test('a fetch that gets no answer ends with every program it started', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const connections: Promise<unknown>[] = [];
  let connected = () => {};
  const first = new Promise<void>((done) => (connected = done));
  const server = createNetServer((socket) => {
    socket.resume().on('error', () => {});
    connections.push(new Promise((closed) => socket.on('close', closed)));
    connected();
  });
  t.after(() => server.close());
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  git(repository, null, 'remote', 'add', 'origin', `http://127.0.0.1:${port}/toy.git`);
  // A foreign folder that looks like Windows. Its program would leave Git alone.
  const system = join(world.root, 'foreign', 'System32');
  mkdirSync(system, { recursive: true });
  const { SystemRoot } = process.env;
  if (SystemRoot !== undefined) {
    copyFileSync(join(SystemRoot, 'System32', 'where.exe'), join(system, 'taskkill.exe'));
    process.env.SystemRoot = dirname(system);
    t.after(() => (process.env.SystemRoot = SystemRoot));
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const programs = { git: gitPath(), gh: join(world.root, 'gh') };
  const fetched = fetchMain(repository, 'refs/remotes/origin/main', programs, null);
  await first;
  const began = performance.now();
  t.mock.timers.tick(35_000);
  await fetched;
  // Git's helper held the connection. By itself it would give up after 30 silent seconds.
  await Promise.all(connections);
  assert.ok(performance.now() - began < 20_000);
});

test('a Codex session that began elsewhere counts for the change of its mark', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const thread = '01a2c3d4-0000-7000-8000-000000000001';
  const environment = { ...world.host.environment, CODEX_THREAD_ID: thread };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // It worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .replaceAll('example-thread-1', thread)
    .replaceAll('"/work/example-project"', JSON.stringify(world.root))
    .replaceAll('example-model-b', 'gpt-6.1-sol')
    .replaceAll('02T04:00', '02T02:00');
  put(
    join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
    rollout,
  );
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [['author', 'codex']],
  );
  // 2,500 tokens in, 1,800 of them cached, and 90 out, at 2, 0.10 and 10 USD per million.
  const listed = (700 * 2 + 1800 * 0.1 + 90 * 10) / 1e6;
  assert.equal(Number(delivery!.costByPart.worker!.maxUsd).toFixed(6), listed.toFixed(6));
  assert.equal(report.figures.unattributed.valued, 0);
});

test('a marked Antigravity conversation counts for its change, one of a routed worker only once', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [author, worker, unmarked] = [1, 2, 3].map(
    (digit) => `0a1b2c3d-0000-4000-8000-00000000000${digit}`,
  );
  const now = () => new Date('2030-01-02T02:00:20Z');
  const marks = () => readdirSync(placesOf(world.home).sessionMarks).length;
  for (const [conversation, routed] of [
    [author, {}],
    [worker, { [ROUTED_WORKER]: '1' }],
  ] as const) {
    const named = { ANTIGRAVITY_CONVERSATION_ID: conversation, ...routed };
    const environment = { ...world.host.environment, ...named };
    await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
    // The routed worker leaves none.
    assert.equal(marks(), 1);
  }
  const answer = {
    ...{ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' },
    ...{ created_at: '2030-01-02T02:00:10Z', model: 'gemini-4-neon-high' },
    ...{ input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000 },
  };
  for (const [conversation, client] of [
    [author, 'antigravity'],
    [worker, 'antigravity-cli'],
    [unmarked, 'antigravity-cli'],
  ])
    put(
      join(
        ...[world.home, '.gemini', client!, 'brain', conversation!],
        ...['.system_generated', 'logs', 'transcript.jsonl'],
      ),
      JSON.stringify(answer) + '\n',
    );
  // The worker's own result counts its conversation, also when the call names its folder: 5,000
  // tokens in and 750 out.
  const work = JSON.parse(
    readFileSync(new URL('../../schema/test/fixtures/v2/work.json', import.meta.url), 'utf8'),
  );
  Object.assign(work, { job: '0a1b2c3d-0000-4000-8000-000000000009', conversation: worker });
  Object.assign(work.attempts[0], { model: 'gemini-4-carbon', apiEquivalentCostUsd: 0.035 });
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  Object.assign(work.binding, {
    delivery: String(PULL),
    base: git(worktree, null, 'rev-parse', 'HEAD~2'),
    head,
  });
  const job = join(placesOf(world.home).routerResults, work.job);
  put(join(job, 'result.json'), JSON.stringify(work));
  put(join(job, PROJECT_FILE), JSON.stringify(await projectIdentity(process.platform, repository)));

  const named = join(world.home, '.gemini', 'antigravity-cli', 'brain', worker!);
  const option = ['--antigravity-conversation', named];
  const { line } = await typed(t, world, repository, {}, option);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  const run = { client: 'antigravity', model: 'gemini-4-neon', effort: 'high' };
  assert.deepEqual(
    delivery?.process.roles?.filter(({ client }) => client === 'antigravity'),
    [{ role: 'author', ...run }],
  );
  // 100,000 tokens in at 3 USD and 10,000 out at 15 USD per million, and what the worker's job
  // recorded. Whether the input was written to a cache (3.75 USD) is not known.
  const { maxUsd, valued } = delivery!.costByPart.worker!;
  assert.equal(valued, 2);
  assert.equal(Number(maxUsd).toFixed(3), (0.375 + 0.15 + 0.035).toFixed(3));
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(
    report.run!.sources.find(({ adapter }) => adapter === 'antigravity-transcript')?.read,
    2,
  );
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

/** Deliveries of a change that has not landed: their test runs, and what GitHub says of the pull request. */
function delivering(t: TestContext) {
  const { world, repository } = project(t, 'tests', false);
  const hand = changes(world, repository);
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const records: string[] = [];
  let stored: string | undefined;
  /** The gate decides about the head of a folder, on the main line of this moment. */
  function decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
    const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base: hand.main(), head, tree };
    records.push(decisionText(gate, subject));
    stored = store(repository, 'decisions', records, at(minute), stored);
  }
  /** One commit on the main line under a title of its own. */
  function landed(message: string, minute: string, branch: string) {
    const merged = ['merge-tree', '--write-tree', hand.main(), branch];
    const [tree] = git(repository, null, ...merged).split('\n');
    const commit = git(
      repository,
      at(minute),
      'commit-tree',
      tree!,
      '-p',
      hand.main(),
      '-m',
      message,
    );
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', commit);
  }
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`;
  const says = (id: string, answers: Readonly<Record<string, number>>) =>
    sessionElsewhere(
      world,
      Object.fromEntries(Object.entries(answers).map(([when, count]) => [when, count * OUTPUT])),
      id,
    );
  const report = async () => (await reported(t, world, repository)).report;
  const results = join(placesOf(world.home).state, 'verify', 'results');
  /** The test run of a delivery, and the collection that `temrax deliver` starts after it. */
  async function tested(folder: string, pull: number, verdict: 'passed' | 'failed' | 'blocked') {
    const run = fixtureObject('verify-result-v1.json');
    const candidate = git(folder, null, 'rev-parse', 'HEAD');
    if (verdict === 'failed') run.counts = { ...run.counts, passed: 4, failed: 1 };
    const reason = { passed: null, failed: 'red_evidence', blocked: 'no_results' }[verdict];
    const name = `${pull}-${candidate}`;
    put(
      join(results, name, 'verify-result.json'),
      JSON.stringify({ ...run, candidate, verdict, reason }),
    );
    const host = { ...world.host, github: () => assert.fail('nobody asks GitHub') };
    const github = [
      '--fetch',
      '--github-repository',
      'toy-org/toy-repo',
      '--github-pull-request',
      `${pull}`,
    ];
    const { exit, line } = await typed(t, { ...world, host }, folder, {}, github);
    assert.equal(exit, EXIT.passed);
    return line;
  }
  async function rows() {
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
    const { report } = await reported(t, world, repository);
    assertSameFigures(html, report);
    const shown = dataOf(html).cost!.outcomes.filter((item) => Number(item.pullRequest) >= 10);
    return shown.map(({ pullRequest, state, reasons, cost }) => ({
      ...{ pullRequest, state, reasons, usd: Number(cost.max) / 1e9 },
    }));
  }
  const more = { repository, at, session, says, decided, landed, report };
  return { ...hand, ...more, tested, rows };
}

test('a refused delivery is a row with its reason and its cost until the change lands', async (t) => {
  const { at, main, session, says, change, mark, squash, decided, tested, rows, report } =
    delivering(t);
  // The same session landed another change first.
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  squash(first, at('10:02'), 12);
  const second = change('second', at('10:04'), main());
  await mark(second, '10:06', session(1));
  says(session(1), { '10:00': 1, '10:05': 2, '10:08': 4 });
  assert.deepEqual(await rows(), [
    {
      ...{ pullRequest: 12, state: 'not_verified', usd: priceOf(1) },
      reasons: ['verification_missing', 'review_missing'],
    },
  ]);

  const line = await tested(second, 13, 'failed');
  assert.deepEqual([line.deliveries, line.verifyResultsAwaitingBinding], [3, 1]);
  const landed = (await rows()).filter((item) => item.pullRequest === 12);
  const refused = { pullRequest: 13, state: 'refused', reasons: ['red_evidence'] };
  // The page asks no service. It remembers the pull request from the collection after the delivery.
  assert.deepEqual(await rows(), [...landed, { ...refused, usd: priceOf(2) }]);
  assert.deepEqual(costsOf(await report()), {
    ...{ 12: [priceOf(1), 0], 13: [priceOf(2), 0], none: priceOf(4) },
  });

  // The next delivery passes the tests and the gate, and nobody has fetched the landing yet.
  commit(second, at('10:09'), 'second.txt', 'Mend it');
  await mark(second, '10:10', session(1));
  await tested(second, 13, 'passed');
  decided(13, second, '10:11');
  assert.deepEqual(await rows(), landed);
  squash(second, at('10:12'), 13);
  assert.deepEqual(costsOf(await report()), {
    ...{ 12: [priceOf(1), 0], 13: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state }) => [pullRequest, state]),
    [
      [12, 'not_verified'],
      [13, 'verified'],
    ],
  );
});

for (const [how, reason] of [
  ['failed', 'red_evidence'],
  ['blocked', 'no_results'],
  ['passed', null],
] as const)
  test(`a change whose last test run ${how} is ${reason ? 'refused' : 'only open'}`, async (t) => {
    const { at, main, session, says, change, mark, tested, rows } = delivering(t);
    const folder = change('only', at('10:00'), main());
    await mark(folder, '10:01', session(1));
    says(session(1), { '10:00': 1 });
    await tested(folder, 13, how);
    const row = { pullRequest: 13, state: 'refused', reasons: [reason], usd: priceOf(1) };
    assert.deepEqual(await rows(), reason === null ? [] : [row]);
  });

test('the gate refuses a delivery until it decides otherwise or main holds the files', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, decided, rows, report } =
    delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(20, lower, '10:02', 'red');
  // The upper branch stands on the lower one, whose work is not its own.
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  decided(21, upper, '10:05', 'red');
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const row = (pullRequest: number, usd: number) => ({
    ...{ pullRequest, state: 'refused', reasons: ['verify_missing'], usd },
  });
  assert.deepEqual(await rows(), [row(20, priceOf(1)), row(21, priceOf(2))]);
  decided(21, upper, '10:06');
  assert.deepEqual(await rows(), [row(20, priceOf(1))]);
  // Somebody landed it by hand, under a title of its own.
  landed('Bring it', '10:07', 'lower');
  assert.deepEqual(await rows(), []);
  assert.equal(git(repository, null, 'log', '-1', '--format=%s', main()), 'Bring it');
  assert.equal(costsOf(await report()).none, priceOf(1 + 2));
});
