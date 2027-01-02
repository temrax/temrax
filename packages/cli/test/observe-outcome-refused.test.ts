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
  const more = { repository, at, session, says, decided, landed, report, lastReport };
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
  squash(first, at('10:02'), 12);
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

test('the gate refuses a delivery until it decides otherwise or main holds the files', async (t) => {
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
  // Somebody landed it by hand, under a title of its own.
  landed('Bring it', '10:07', 'lower');
  assert.deepEqual(await rows(), []);
  assert.equal(git(repository, null, 'log', '-1', '--format=%s', main()), 'Bring it');
  assert.equal(costsOf(lastReport()).none, priceOf(1 + 2));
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
  const { at, main, session, says, change, mark, squash, decided, lastReport, rows } =
    delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(1));
  decided(21, upper, '10:05', 'red');
  // The session goes back to the lower branch and lands it.
  await mark(lower, '10:08', session(1));
  squash(lower, at('10:10'), 20);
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

test('a refused change merged by hand onto moved main is no longer refused, while an unmerged one stays refused', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, decided, lastReport, rows } =
    delivering(t);
  const merged = change('merged-by-hand', at('10:00'), main());
  await mark(merged, '10:01', session(1));
  decided(30, merged, '10:02', 'red');
  const open = change('still-open', at('10:03'), main());
  await mark(open, '10:04', session(2));
  decided(31, open, '10:05', 'red');
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });

  // Main moves with an unrelated change before the refused branch is merged by hand.
  const other = change('unrelated', at('10:06'), main());
  landed('Unrelated (#39)', '10:07', 'unrelated');
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state }) => [pullRequest, state]),
    [
      [30, 'refused'],
      [31, 'refused'],
    ],
  );

  // Person merges the refused branch onto moved main under a custom title (different tree than branch tip).
  landed('Manual rebase merge', '10:08', 'merged-by-hand');
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [[31, 'refused', priceOf(2)]],
  );
  // No amount disappears: the manually merged change's cost remains accounted for in none.
  assert.equal(costsOf(lastReport()).none, priceOf(1));
  assert.ok(other);
});

test('a gate-refused change fast-forwarded onto main by hand shows as not_verified with its cost', async (t) => {
  const { repository, at, main, session, says, change, mark, decided, lastReport, rows } =
    delivering(t);
  const fast = change('ff-refused', at('10:00'), main());
  await mark(fast, '10:01', session(1));
  decided(40, fast, '10:02', 'red');
  says(session(1), { '10:00': 1 });
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [[40, 'refused', priceOf(1)]],
  );

  // Person fast-forwards main directly to the refused head without any PR number in the subject.
  const head = git(fast, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [[40, 'not_verified', priceOf(1)]],
  );
  assert.equal(costsOf(lastReport()).none, 0);
});
