// How the sessions of each client count for a change: roles, helpers, and several projects at once.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import childProcess, { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyze,
  checkedOutPlace,
  readJournal,
  streamLayout,
  fileDestination,
  defaultPredicate,
  type ObservationReport,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { attributeUsage, ROUTED_WORKER } from '@temrax/telemetry';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { PROJECT_FILE, projectIdentity } from '../src/project-identity.ts';
import { markCaller, markJob } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { MODEL } from './support/world.ts';
import {
  changes,
  commit,
  OUTPUT,
  priceOf,
  project,
  PULL,
  put,
  reported,
  sessionElsewhere,
  typed,
} from './support/observe-outcome.ts';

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
  const { world, repository } = project(t, 'tests', false, true);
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

test(
  'a session and a setup check name the private folder that Windows refused',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { world, repository } = project(t, 'tests', false, true);
    const { root } = placesOf(world.home);
    rmSync(root, { recursive: true, force: true });
    const original = execFileSync;
    const mock = t.mock.method(
      childProcess,
      'execFileSync',
      (file: string, args: string[], options: object) => {
        if (args[1] === '/reset')
          throw Object.assign(new Error('denied'), { status: 5, stderr: 'denied' });
        return original(file, args, options);
      },
    );
    syncBuiltinESMExports();
    t.after(() => {
      mock.mock.restore();
      syncBuiltinESMExports();
    });
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
    const host = { ...world.host, environment };
    const said = async (...args: string[]) => {
      const exit = await run([...args, '--repository', repository], host);
      const { hint, message } = JSON.parse(world.lines.at(-1)!);
      assert.ok((hint ?? message).includes(`the private folder ${root}. `), world.lines.at(-1));
      assert.doesNotMatch(hint ?? message, /sandbox/u);
      return exit;
    };
    assert.equal(await said('observe', 'session', '--role', 'architect'), EXIT.passed);
    assert.notEqual(await said('verify', 'check'), EXIT.passed);
  },
);

test('planning counts for the pull request it names, in a session of its own or before the building', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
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
    JSON.stringify({
      delivery: delivery?.delivery,
      roles: delivery?.process.roles,
      gaps: report.gaps,
      marks: existsSync(placesOf(world.home).sessionMarks)
        ? readdirSync(placesOf(world.home).sessionMarks)
        : [],
    }),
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

test('a multi-project Antigravity conversation counts only this project and reports undecidable turns without USD', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  // A second project on the same computer where the same conversation also works.
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  // Main of this project moves at 10:00 so delivery 21's branch starts at 10:00.
  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const first = change('first', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(first, '2030-01-02T10:40:00Z', 21);

  const shared = '0a1b2c3d-0000-4000-8000-0000000000a1';
  const localOnly = '0a1b2c3d-0000-4000-8000-0000000000a2';
  const markAgy = (folder: string, at: string, id = shared) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: id },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );
  await markAgy(other, '09:00:00');
  await markAgy(first, '10:30:00');
  await markAgy(other, '11:30:00');

  // Transcript with 200 foreign turns before 09:00, 2 undecidable turns before branch start (10:00),
  // 1 own turn for PR #21 (10:20), 3 foreign turns before 11:30, and 2 undecidable turns after 11:30.
  const step = (index: number, at: string, input: number, output: number) => ({
    step_index: index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: `2030-01-02T${at}Z`,
    model: 'gemini-4-neon-high',
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: output,
  });
  const sharedSteps = [
    ...Array.from({ length: 200 }, (_, i) =>
      step(
        i,
        `08:${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
        200_000,
        20_000,
      ),
    ),
    step(200, '09:30:00', 100_000, 10_000),
    step(201, '09:40:00', 100_000, 10_000),
    step(202, '10:20:00', 100_000, 10_000),
    step(203, '11:10:00', 100_000, 10_000),
    step(204, '11:15:00', 100_000, 10_000),
    step(205, '11:20:00', 100_000, 10_000),
    step(206, '11:45:00', 100_000, 10_000),
    step(207, '11:50:00', 100_000, 10_000),
  ];
  const transcriptPath = (id: string) =>
    join(
      world.home,
      '.gemini',
      'antigravity',
      'brain',
      id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
  put(transcriptPath(shared), sharedSteps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  const observeOnce = async () => {
    const stderrBefore = world.output.stderr.length;
    const { exit, line } = await typed(t, world, repository);
    assert.equal(exit, EXIT.passed);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const markdown = readFileSync(line.report, 'utf8');
    const stderr = world.output.stderr.slice(stderrBefore);
    return { line, report, markdown, stderr };
  };

  const firstRun = await observeOnce();
  const pr21 = firstRun.report.deliveries.find((d) => d.delivery === '21');
  assert.ok(pr21);
  // 100,000 input at 3.75 USD max + 10,000 output at 15 USD per million = 0.525 USD.
  assert.equal(pr21.costByPart.worker?.valued, 1);
  assert.equal(Number(pr21.costByPart.worker?.maxUsd).toFixed(3), '0.525');
  // Pre-branch undecidable work at 09:30/09:40 still warns that early reading may be missing.
  assert.equal(pr21.coverage.gapEvents['attribution/missing_source'], 1);
  // Neither the 203 proven-foreign turns nor the 4 undecidable turns enter unattributed USD.
  assert.equal(firstRun.report.figures.unattributed.valued, 0);
  assert.equal(firstRun.report.figures.unattributed.maxUsd, null);
  assert.equal(firstRun.report.figures.undecidableSharedUsage, 4);
  assert.equal(firstRun.line.undecidableSharedUsage, 4);
  assert.ok(
    firstRun.report.gaps.some(
      (g) => g.id === 'shared_session_usage_undecidable' && g.records === 4,
    ),
  );
  assert.match(firstRun.markdown, /shared_session_usage_undecidable.*4/u);
  assert.match(firstRun.stderr, /4 responses from sessions used in other projects/u);

  // Only the 1 own usage entered the journal, never the 207 foreign/undecidable ones.
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const journal = await readJournal(
    fileDestination(streamLayout(store, { namespace: 'observation' }, 'operational')),
  );
  const agyUsages = journal.entries.filter(
    ({ event }) => event.source.adapter === 'antigravity-transcript' && event.kind === 'usage',
  );
  assert.equal(agyUsages.length, 1);

  // Second run hits session memory and keeps the exact same count without appending.
  const secondRun = await observeOnce();
  assert.equal(secondRun.line.reusedSessions, 1);
  assert.equal(secondRun.line.appended, 0);
  assert.equal(secondRun.report.figures.undecidableSharedUsage, 4);

  // UI excludes all foreign and undecidable turns from `unbound` and shows the single count.
  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), EXIT.passed);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const pageData = dataOf(html);
  assert.deepEqual(pageData.cost?.unbound, []);
  assert.equal(pageData.cost?.undecidableSharedUsage, 4);

  // When a later delivery lands in this project, previously undecidable turns (11:45, 11:50) bind to it.
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  commit(repository, '2030-01-02T11:40:00Z', 'second-base.txt', 'Prepare second');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const second = change('second', '2030-01-02T11:42:00Z', 'refs/remotes/origin/main');
  await markAgy(second, '11:55:00');
  squash(second, '2030-01-02T11:58:00Z', 22);
  const afterSecond = await observeOnce();
  const pr22 = afterSecond.report.deliveries.find((d) => d.delivery === '22');
  assert.equal(pr22?.costByPart.worker?.valued, 2);
  assert.equal(Number(pr22?.costByPart.worker?.maxUsd).toFixed(3), '1.050');
  assert.equal(afterSecond.report.figures.unattributed.valued, 0);
  assert.equal(afterSecond.report.figures.undecidableSharedUsage, 2);

  // Single-project counterpart: an Antigravity conversation marked only here keeps real unattributed USD.
  await markAgy(first, '10:31:00', localOnly);
  put(
    transcriptPath(localOnly),
    [step(0, '10:25:00', 100_000, 10_000), step(1, '12:10:00', 100_000, 10_000)]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );
  const withSingle = await observeOnce();
  assert.equal(withSingle.report.figures.unattributed.valued, 1);
  assert.equal(Number(withSingle.report.figures.unattributed.maxUsd).toFixed(3), '0.525');
  assert.equal(withSingle.report.figures.undecidableSharedUsage, 2);
});

test('multi-project Claude Code and Codex sessions follow the same rule as Antigravity', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const branch = change('both', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(branch, '2030-01-02T10:40:00Z', 31);

  const claudeId = '1f2e3d4c-0000-4000-8000-0000000000c1';
  const codexId = '01a2c3d4-0000-7000-8000-0000000000c2';
  const markEnv = (env: Record<string, string>, folder: string, at: string) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ...env },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );

  // Claude Code session: foreign at 08:30 (before 09:00 mark), own at 10:20 (PR #31), undecidable at 11:10.
  await markEnv({ CLAUDE_CODE_SESSION_ID: claudeId }, other, '09:00:00');
  await markEnv({ CLAUDE_CODE_SESSION_ID: claudeId }, branch, '10:30:00');
  sessionElsewhere(world, { '08:30': 4 * OUTPUT, '10:20': OUTPUT, '11:10': 2 * OUTPUT }, claudeId);

  // Codex session: foreign at 08:40 (before 09:00 mark), own at 10:22 (PR #31), undecidable at 11:15.
  await markEnv({ CODEX_THREAD_ID: codexId }, other, '09:00:00');
  await markEnv({ CODEX_THREAD_ID: codexId }, branch, '10:30:00');
  const [meta, ...rest] = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  Object.assign(meta.payload, { id: codexId, session_id: codexId, cwd: world.root });
  const tokenLine = rest.find(
    (entry) =>
      entry.type === 'event_msg' &&
      entry.payload?.type === 'token_count' &&
      entry.payload?.info !== null,
  );
  const turnCtx = rest.find((entry) => entry.type === 'turn_context');
  turnCtx.payload.model = 'gpt-6.1-sol';
  const cumulative = (stepIndex: number, at: string) => ({
    ...structuredClone(tokenLine),
    timestamp: `2030-01-02T${at}Z`,
    payload: {
      ...structuredClone(tokenLine.payload),
      info: {
        ...structuredClone(tokenLine.payload.info),
        total_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: stepIndex * OUTPUT,
          reasoning_output_tokens: 0,
          total_tokens: stepIndex * OUTPUT,
        },
        last_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: OUTPUT,
          reasoning_output_tokens: 0,
          total_tokens: OUTPUT,
        },
      },
    },
  });
  put(
    join(world.home, '.codex', 'sessions', `rollout-2030-01-02T08-00-00-${codexId}.jsonl`),
    [
      { ...meta, timestamp: '2030-01-02T08:00:00Z' },
      { ...turnCtx, timestamp: '2030-01-02T08:00:01Z' },
      cumulative(1, '08:40:00'),
      cumulative(2, '10:22:00'),
      cumulative(3, '11:15:00'),
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );

  const { report } = await reported(t, world, repository);
  const pr31 = report.deliveries.find((d) => d.delivery === '31');
  assert.equal(pr31?.costByPart.worker?.valued, 2);
  // Claude 100k output at 0.50 USD/M (0.05) + Codex gpt-6.1-sol 100k output at 10 USD/M (1.00).
  assert.equal(Number(pr31?.costByPart.worker?.maxUsd).toFixed(2), (priceOf(1) + 1).toFixed(2));
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(report.figures.unattributed.maxUsd, null);
  assert.equal(report.figures.undecidableSharedUsage, 2);
});

test('an existing 1.4.0 journal keeps every delivery cost to the cent while leaving shared foreign and undecidable turns out of unattributed cost', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const first = change('first', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(first, '2030-01-02T10:40:00Z', 41);
  const second = change('second', '2030-01-02T11:00:00Z', 'refs/remotes/origin/main');
  squash(second, '2030-01-02T11:40:00Z', 42);

  const shared = '0a1b2c3d-0000-4000-8000-0000000000d1';
  const markAgy = (folder: string, at: string) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: shared },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );
  await markAgy(first, '10:30:00');
  await markAgy(second, '11:30:00');

  const step = (index: number, at: string, input: number, output: number) => ({
    step_index: index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: `2030-01-02T${at}Z`,
    model: 'gemini-4-neon-high',
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: output,
  });
  const initialSteps = [
    // 50 foreign turns before 09:00 (still stored in the pre-upgrade 1.4.0 journal)
    ...Array.from({ length: 50 }, (_, i) =>
      step(i, `08:${String(i).padStart(2, '0')}:00`, 200_000, 20_000),
    ),
    // 2 undecidable turns before branch start (10:00)
    step(50, '09:30:00', 100_000, 10_000),
    step(51, '09:45:00', 100_000, 10_000),
    // Delivery 41 own work
    step(52, '10:20:00', 100_000, 10_000),
    // Delivery 42 own work
    step(53, '11:20:00', 200_000, 20_000),
    // 1 undecidable turn after last mark
    step(54, '12:10:00', 100_000, 10_000),
  ];
  const transcript = join(
    world.home,
    '.gemini',
    'antigravity',
    'brain',
    shared,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  put(transcript, initialSteps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  // Step 1: Collect before any foreign mark exists -> writes ALL 55 turns into journal segments (1.4.0 state).
  const before = await reported(t, world, repository);
  assert.equal(before.report.figures.unattributed.valued, 53);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const journalDir = join(store, '.temrax', 'observation', 'operational', 'journal');
  const snapshotSegments = () =>
    new Map(
      readdirSync(journalDir)
        .filter((name) => name.endsWith('.jsonl'))
        .sort()
        .map((name) => [name, readFileSync(join(journalDir, name), 'utf8')] as const),
    );
  const segments140 = snapshotSegments();
  const lines140 = [...segments140.values()].flatMap((text) => text.trim().split('\n'));
  // Baseline 1.4.0 analysis on this exact journal (no sharedSessions option):
  const baseDeliveries = before.report.deliveries.map((d) => ({
    delivery: d.delivery,
    merges: [],
  }));
  const analysis140 = analyze({
    journalLines: lines140,
    attribution: attributeUsage(lines140),
    deliveries: baseDeliveries,
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  const cost140 = new Map(
    before.report.deliveries.map((d) => [d.delivery, [d.cost.minUsd, d.cost.maxUsd] as const]),
  );
  assert.ok(Number(analysis140.unattributed.maxNano ?? 0n) > 0);

  // Step 2: Now the foreign mark at 09:00 proves this conversation worked in another project.
  await markAgy(other, '09:00:00');
  const upgraded = await reported(t, world, repository);
  // Existing 1.4.0 journal segments are never rewritten.
  const segmentsAfterUpgrade = snapshotSegments();
  for (const [name, content] of segments140) assert.equal(segmentsAfterUpgrade.get(name), content);
  // Every delivery keeps its exact cost to the cent.
  for (const delivery of upgraded.report.deliveries) {
    assert.deepEqual([delivery.cost.minUsd, delivery.cost.maxUsd], cost140.get(delivery.delivery));
  }
  assert.equal(upgraded.report.figures.unattributed.valued, 0);
  assert.equal(upgraded.report.figures.unattributed.maxUsd, null);
  // Deduplicated against the transcript on disk: 3 undecidable turns (09:30, 09:45, 12:10), not 6.
  assert.equal(upgraded.report.figures.undecidableSharedUsage, 3);

  // Step 3: Appending 1 new undecidable turn to the transcript raises the count to 4 without storing it.
  put(
    transcript,
    [...initialSteps, step(55, '12:20:00', 100_000, 10_000)]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );
  const afterNewTurn = await reported(t, world, repository);
  assert.deepEqual(snapshotSegments(), segmentsAfterUpgrade);
  assert.equal(afterNewTurn.report.figures.unattributed.valued, 0);
  assert.equal(afterNewTurn.report.figures.undecidableSharedUsage, 4);

  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), EXIT.passed);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const pageData = dataOf(html);
  assert.deepEqual(pageData.cost?.unbound, []);
  assert.equal(pageData.cost?.undecidableSharedUsage, 4);
});

test('checkedOutPlace reads HEAD and common Git dir together and refuses unborn checkouts', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const { gitExecutable } = await import('../src/settings.ts');
  const { parseOptions } = await import('../src/options.ts');
  const gitProgram = gitExecutable(world.host, parseOptions([], {}));

  const place = await checkedOutPlace(worktree, gitProgram);
  assert.ok(place !== null);
  assert.equal(place.head, git(worktree, null, 'rev-parse', 'HEAD'));
  assert.equal(
    place.commonDir.replaceAll('\\', '/').toLowerCase(),
    join(repository, '.git').replaceAll('\\', '/').toLowerCase(),
  );

  // Refusal twin: an unborn repository has no HEAD commit and returns null.
  const unborn = join(world.root, 'unborn');
  mkdirSync(unborn);
  git(unborn, null, 'init', '--quiet', '--initial-branch=main');
  assert.equal(await checkedOutPlace(unborn, gitProgram), null);
});

test('session mark matches projectIdentity on a non-GitHub origin when local site lookup fails', async (t) => {
  const { namesProject, observedSite, projectIdentity } =
    await import('../src/project-identity.ts');
  const { markSession } = await import('../src/session-mark.ts');
  const { gitExecutable } = await import('../src/settings.ts');
  const { parseOptions } = await import('../src/options.ts');

  for (const fault of ['stale-origin-head', 'invalid-main-config'] as const) {
    const { world, repository, worktree } = project(t, 'tests', false);
    const gitProgram = gitExecutable(world.host, parseOptions([], {}));
    git(repository, null, 'remote', 'add', 'origin', 'https://forge.example/team/cart.git');
    if (fault === 'stale-origin-head') {
      git(repository, null, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/gone');
    } else {
      put(join(repository, 'temrax.config.json'), '[]\n');
      git(repository, null, 'add', 'temrax.config.json');
      git(repository, '2030-01-02T01:30:00Z', 'commit', '-m', 'Invalid config on main');
    }
    const environment = {
      ...world.host.environment,
      CODEX_THREAD_ID: `01a2c3d4-0000-7000-8000-00000000009${fault === 'stale-origin-head' ? '1' : '2'}`,
    };
    const outcome = await markSession({ ...world.host, environment }, worktree);
    assert.equal(outcome, 'marked', fault);

    const marksFolder = placesOf(realpathSync.native(world.home)).sessionMarks;
    const [markFile] = readdirSync(marksFolder);
    const mark = JSON.parse(readFileSync(join(marksFolder, markFile!), 'utf8')) as {
      project: unknown;
    };
    const site = await observedSite(repository, gitProgram);
    const observed = await projectIdentity(process.platform, repository, null, gitProgram, site);
    assert.equal(
      namesProject(JSON.stringify(mark.project), observed),
      true,
      `${fault}: mark project must match observed projectIdentity`,
    );

    // Refusal twin: a different non-GitHub project must not match the mark.
    const foreign = join(world.root, `foreign-${fault}`);
    mkdirSync(foreign);
    git(foreign, null, 'init', '--quiet', '--initial-branch=main');
    git(foreign, null, 'remote', 'add', 'origin', 'https://forge.example/other/repo.git');
    const foreignSite = await observedSite(foreign, gitProgram);
    const foreignId = await projectIdentity(
      process.platform,
      foreign,
      null,
      gitProgram,
      foreignSite,
    );
    assert.equal(namesProject(JSON.stringify(mark.project), foreignId), false, fault);
  }
});
