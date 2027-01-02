// What `temrax deliver` merged, read back by `temrax observe` (REQ-OBS-004): the main line moved to
// the pull request's own commit, and only the stored gate decision names the pull request. Typed in
// the project folder, the command needs no option. Every name, time and value is invented.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { unrecordedSentence, type ObservationReport } from '@temrax/observer';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { markCaller } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import { MODEL, type World } from './support/world.ts';
import {
  changes,
  commit,
  delivered,
  OUTPUT,
  priceOf,
  project,
  PULL,
  put,
  sessionElsewhere,
  storeProof,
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
    assert.ok(markdown.includes(`| 3 | \`checked\` (\`${level}\`) · verified |`));
    // The response before the first commit counts too, the one after the landing does not.
    const { costPerCheckedDelivery, unattributed } = report.figures;
    assert.deepEqual([costPerCheckedDelivery.deliveries, unattributed.valued], [1, 1]);
    assert.ok(Number(costPerCheckedDelivery.perDelivery?.minUsd) > 0);
    assert.deepEqual(line.proofs, { verified: 1, open: 0, earlier: 0 });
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
    'Cost per verified outcome: 0.20 USD over 1 change checked by tests (estimate at API list prices).',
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

test('a result of the main line without a record on this computer is said, here and on the page', async (t) => {
  const { world, repository } = project(t, 'red', false);
  const landed = (at: string, file: string, message: string) => {
    commit(repository, at, file, message);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  };
  const said = async () => (await typed(t, world, repository)).sentence!;
  const onPage = async () => {
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    return dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8')).cost!.unrecorded;
  };
  landed('2030-01-02T04:00:00Z', 'plan.md', 'Plan\n\nCriterion none: only the plan');
  assert.ok(!(await said()).includes(unrecordedSentence));
  assert.equal(await onPage(), undefined);

  const asked = 'Total\n\n- Criterion total: The total is correct => 2';
  landed('2030-01-02T05:00:00Z', 'total.md', asked);
  assert.ok((await said()).includes(unrecordedSentence), await said());
  assert.equal(await onPage(), unrecordedSentence);

  // The computer that delivered holds the proof of the result, and keeps the words of today.
  const zero = '0'.repeat(40);
  storeProof(repository, { base: zero, head: zero, tree: zero });
  assert.ok(!(await said()).includes(unrecordedSentence));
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
