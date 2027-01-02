// A change whose delivery was refused: its row, its cost, and when the refusal is over.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type ObservationReport } from '@temrax/observer';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { git } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import {
  changes,
  commit,
  costsOf,
  decisionText,
  type Gate,
  OUTPUT,
  priceOf,
  project,
  put,
  reported,
  sessionElsewhere,
  storeFast,
  typed,
} from './support/observe-outcome.ts';

/** Deliveries of a change that has not landed: their test runs, and what GitHub says of the pull request. */
function delivering(t: TestContext) {
  const { world, repository } = project(t, 'tests', false, true);
  const hand = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const records: string[] = [];
  let hasStored = false;
  /** The gate decides about the head of a folder, on the main line of this moment. */
  function decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
    const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base: hand.main(), head, tree };
    records.push(decisionText(gate, subject));
    storeFast(repository, 'decisions', records, at(minute), hasStored);
    hasStored = true;
  }
  /** One commit on the main line under a title of its own. */
  function landed(message: string, minute: string, branch: string) {
    const originMain = 'refs/remotes/origin/main';
    const merged = ['merge-tree', '--write-tree', originMain, branch];
    const [tree] = git(repository, null, ...merged).split('\n');
    const commit = git(
      repository,
      at(minute),
      'commit-tree',
      tree!,
      '-p',
      originMain,
      '-m',
      message,
    );
    git(repository, null, 'update-ref', originMain, commit);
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
  let latestReport: ObservationReport | undefined;
  async function rows() {
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
    const { report } = await reported(t, world, repository);
    latestReport = report;
    assertSameFigures(html, report);
    const shown = dataOf(html).cost!.outcomes.filter((item) => Number(item.pullRequest) >= 10);
    return shown.map(({ pullRequest, state, reasons, cost }) => ({
      ...{ pullRequest, state, reasons, usd: Number(cost.max) / 1e9 },
    }));
  }
  const lastReport = () => {
    assert.ok(latestReport);
    return latestReport;
  };
  const more = { world, repository, at, session, says, decided, landed, report, lastReport };
  return { ...hand, ...more, tested, rows };
}

test('a refused delivery is a row with its reason and its cost until the change lands', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    mark,
    merge,
    squash,
    decided,
    tested,
    rows,
    report,
    lastReport,
  } = delivering(t);
  // The same session landed another change first.
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  merge(first, at('10:02'), 12);
  const second = change('second', at('10:04'), main());
  await mark(second, '10:06', session(1));
  says(session(1), { '10:00': 1, '10:05': 2, '10:08': 4 });
  const landed = await rows();
  assert.deepEqual(landed, [
    {
      ...{ pullRequest: 12, state: 'not_verified', usd: priceOf(1) },
      reasons: ['verification_missing', 'review_missing'],
    },
  ]);

  const line = await tested(second, 13, 'failed');
  assert.deepEqual([line.deliveries, line.verifyResultsAwaitingBinding], [3, 1]);
  const refused = { pullRequest: 13, state: 'refused', reasons: ['red_evidence'] };
  // The page asks no service. It remembers the pull request from the collection after the delivery.
  assert.deepEqual(await rows(), [...landed, { ...refused, usd: priceOf(2) }]);
  assert.deepEqual(costsOf(lastReport()), {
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
      [13, 'earlier'],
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

test('a later gate decision supersedes a refusal, an unlinked copy cannot', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, decided, rows, lastReport } =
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
  // An identical snapshot with no link to the refused head cannot settle that refusal.
  landed('Bring it', '10:07', 'lower');
  assert.deepEqual(await rows(), [row(20, priceOf(1))]);
  assert.equal(git(repository, null, 'log', '-1', '--format=%s', main()), 'Bring it');
  assert.deepEqual(costsOf(lastReport()), { 20: [priceOf(1), 0], none: priceOf(2) });
});

test('a refused change is over when "Rebase and merge" brought its files, and another one stays', async (t) => {
  const { repository, at, main, session, change, mark, decided, rows } = delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(20, lower, '10:02', 'red');
  const other = change('other', at('10:03'), main());
  await mark(other, '10:04', session(2));
  decided(21, other, '10:05', 'red');
  const upper = change('upper', at('10:06'), 'lower');
  await mark(upper, '10:07', session(3));
  decided(22, upper, '10:08');
  const states = async () => (await rows()).map(({ pullRequest, state }) => [pullRequest, state]);
  assert.deepEqual(await states(), [
    [20, 'refused'],
    [21, 'refused'],
  ]);
  // The button writes both commits of the upper one anew. Main ends with other files than the lower one has.
  for (const branch of ['lower', 'upper']) {
    const words = git(repository, null, 'log', '-1', '--format=%B', branch);
    const written = ['commit-tree', `${branch}^{tree}`, '-p', main(), '-m', words];
    const commit = git(repository, at('10:09'), ...written);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', commit);
  }
  assert.deepEqual(await states(), [
    [22, 'earlier'],
    [21, 'refused'],
  ]);
});

test('a change keeps the work after the refusal of the one that stands on it', async (t) => {
  const { at, main, session, says, change, mark, merge, decided, lastReport, rows } = delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(1));
  decided(21, upper, '10:05', 'red');
  // The session goes back to the lower branch and lands it.
  await mark(lower, '10:08', session(1));
  merge(lower, at('10:10'), 20);
  says(session(1), { '10:00': 1, '10:03': 2, '10:07': 4, '10:09': 8 });
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [
      [20, 'not_verified', priceOf(1 + 4 + 8)],
      [21, 'refused', priceOf(2)],
    ],
  );
  assert.equal(costsOf(lastReport()).none, 0);
});

test('an issue number alone shows the commit on the cost page', async (t) => {
  const { repository, world, main, at, landed, change, mark, says, session } = delivering(t);
  const work = change('total', at('10:00'), main());
  await mark(work, '10:01', session(1));
  says(session(1), { '10:00': 1 });
  landed('Fix the total (#7)', '10:03', 'total');
  const commit = main();
  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const row = dataOf(html).cost!.outcomes.find((item) =>
    item.evidence.merges.some((merge) => merge.commit === commit),
  );
  assert.deepEqual([row?.id, row?.pullRequest], [commit, null]);
});

test('a different change cannot take a refusal by number', async (t) => {
  const { main, session, at, change, mark, decided, says, rows, lastReport, landed } =
    delivering(t);
  const refused = change('refused', at('10:00'), main());
  await mark(refused, '10:01', session(1));
  decided(42, refused, '10:02', 'red');
  says(session(1), { '10:00': 2 });
  const before = await rows();
  assert.deepEqual(
    before.map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [[42, 'refused', priceOf(2)]],
  );
  const other = change('other', at('10:03'), main());
  await mark(other, '10:04', session(2));
  says(session(2), { '10:03': 3 });
  landed('Fix the total (#42)', '10:05', 'other');
  assert.deepEqual(await rows(), before);
  assert.deepEqual(costsOf(lastReport()), {
    42: [priceOf(2), 0],
    [main()]: [priceOf(3), 0],
    none: 0,
  });
});

test('a local merge of the refused head after main moves keeps its own cost once', async (t) => {
  const { repository, main, session, at, change, mark, decided, says, rows, lastReport, landed } =
    delivering(t);
  const refused = change('refused', at('10:00'), main());
  await mark(refused, '10:01', session(1));
  decided(42, refused, '10:02', 'red');
  says(session(1), { '10:00': 2 });
  change('separate', at('10:03'), main());
  landed('Separate', '10:04', 'separate');
  const head = git(refused, null, 'rev-parse', 'HEAD');
  const tree = git(repository, null, 'merge-tree', '--write-tree', main(), head);
  const merged = git(
    repository,
    at('10:05'),
    'commit-tree',
    tree,
    '-p',
    main(),
    '-p',
    head,
    '-m',
    "Merge branch 'refused'",
  );
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', merged);
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [[42, 'not_verified', priceOf(2)]],
  );
  assert.deepEqual(costsOf(lastReport()), { 42: [priceOf(2), 0], none: 0 });
});

test('two references to one issue stay separate on the cost page', async (t) => {
  const { repository, world, main, at, landed, change } = delivering(t);
  const commits: string[] = [];
  for (const [i, name] of ['first', 'second'].entries()) {
    change(name, at('10:0' + i * 2), main());
    landed(name + ' (#7)', '10:0' + (i * 2 + 1), name);
    commits.push(main());
  }
  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const rows = dataOf(html).cost!.outcomes.filter((row) => commits.includes(row.id));
  assert.deepEqual(rows.map((row) => row.id).sort(), commits.sort());
  assert.ok(rows.every((row) => row.pullRequest === null));
});

test('an unrelated commit with an identical tree leaves the refusal open', async (t) => {
  const { at, main, change, decided, landed, rows } = delivering(t);
  const work = change('refused', at('10:00'), main());
  decided(42, work, '10:02', 'red');
  landed('Independent work (#9)', '10:05', 'refused');
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state }) => [pullRequest, state]),
    [[42, 'refused']],
  );
});

for (const pull of [42, 55]) {
  test(`a manual fast-forward after ${pull === 42 ? 'a gate refusal' : 'failed tests'} retains the cost once`, async (t) => {
    const { repository, at, main, session, says, change, mark, decided, tested, rows, lastReport } =
      delivering(t);
    const folder = change('refused', at('10:00'), main());
    await mark(folder, '10:01', session(1));
    says(session(1), { '10:00': 2 });
    if (pull === 42) decided(pull, folder, '10:02', 'red');
    else await tested(folder, pull, 'failed');
    const amounts = async () =>
      (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]);
    assert.deepEqual(await amounts(), [[pull, 'refused', priceOf(2)]]);
    const head = git(folder, null, 'rev-parse', 'HEAD');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    for (const read of ['first', 'later']) {
      assert.deepEqual(await amounts(), [[pull, 'not_verified', priceOf(2)]], read);
      assert.deepEqual(costsOf(lastReport()), { [pull]: [priceOf(2), 0], none: 0 }, read);
    }
  });
}
