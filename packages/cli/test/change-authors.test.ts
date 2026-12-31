// Who wrote a change. The rule behind every case: no model of a family that wrote in a change may
// review it, so what cannot be known is asked for. Commits are real, sessions and marks invented.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { authorOf, changeAuthors, namedAuthors } from '../src/change-authors.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { projectIdentity } from '../src/project-identity.ts';
import { sessionModels } from '../src/session-models.ts';
import { fileSession } from '@temrax/telemetry';
import workResult from '../../telemetry/test/fixtures/router-work-result-v2.json' with { type: 'json' };
import { asks, FAMILIES, GEMINI, profile, world, wrote } from './support/change-authors.ts';
import {
  answersOf,
  recordOf,
  recordPath,
  REVIEWED,
  reviewCheckout,
  write,
  type Session,
} from './support/review-checkout.ts';
import { API_MODEL, NAME, PULL } from './support/review-platform.ts';
import { gitPath, MODEL } from './support/world.ts';

test('a commit that left the branch still names its session', async (t) => {
  const histories: [string, (w: ReturnType<typeof world>) => void | Promise<void>][] = [
    ['amended', ({ local }) => void local('commit', '-q', '--amend', '-m', 'Other words')],
    [
      'squashed',
      ({ local, commit }) => {
        commit({ 'example.ts': 'export const example = 8;\n' });
        local('reset', '-q', '--soft', 'main');
        local('commit', '-q', '-m', 'One commit');
      },
    ],
    [
      'rebased',
      ({ local, row }) => {
        local('checkout', '-q', 'main');
        local('commit', '-q', '--allow-empty', '-m', 'Main goes on');
        row.base = local('rev-parse', 'HEAD');
        local('checkout', '-q', 'feature');
        local('rebase', '-q', 'main');
      },
    ],
  ];
  for (const [what, rewrite] of histories) {
    const w = world(t);
    await w.mark(w.codex, { folder: w.linked() });
    const marked = w.local('rev-parse', 'HEAD');
    await rewrite(w);
    assert.throws(() => w.local('merge-base', '--is-ancestor', marked, 'HEAD'), what);
    assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gpt'), what);
    // Without its mark nothing points to the other session.
    rmSync(placesOf(w.world.home).sessionMarks, { recursive: true });
    assert.deepEqual(await w.ask(w.claude), wrote('claude'), what);
  }
});

test('a session counts wherever it began, and not for the work of others', async (t) => {
  const w = world(t);
  const agy = w.session('antigravity', GEMINI);
  // Another change, a landed commit and the same number in another project.
  w.local('checkout', '-q', '-b', 'other', 'main');
  w.commit({ 'other.ts': 'export const other = 1;\n' });
  await w.mark(w.codex);
  const elsewhere = join(w.world.root, 'elsewhere');
  mkdirSync(elsewhere);
  for (const args of [
    ['init', '-q'],
    ['remote', 'add', 'origin', 'https://github.com/example-org/another.git'],
    [
      '-c',
      'user.name=E',
      '-c',
      'user.email=e@example.invalid',
      'commit',
      '-qm',
      'x',
      '--allow-empty',
    ],
  ])
    w.local('-C', elsewhere, ...args);
  await w.mark(agy, { folder: elsewhere, pullRequest: PULL });
  w.local('checkout', '-q', 'main');
  w.row.base = w.commit({ 'landed.ts': 'export const landed = 1;\n' });
  await w.mark(w.codex);
  w.local('checkout', '-q', 'feature');
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));
  // The branch takes the landed change in.
  w.local('merge', '-q', 'main');
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));

  // From another worktree, and from main by the number of the pull request.
  const linked = join(w.world.root, 'linked');
  w.local('worktree', 'add', '-q', '--detach', linked, 'feature');
  await w.mark(w.codex, { folder: linked });
  w.local('checkout', '-q', 'main');
  await w.mark(agy, { pullRequest: PULL });
  w.local('checkout', '-q', 'feature');
  assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gemini', 'gpt'));
});

test('work that was marked before its first commit counts from the start of the branch', async (t) => {
  const w = world(t);
  w.local('checkout', '-q', 'main');
  await w.mark(w.codex, { at: new Date(Date.now() - 3_600_000) });
  w.local('branch', '-q', '-D', 'feature');
  w.local('checkout', '-q', '-b', 'feature');
  w.commit({ 'example.ts': 'export const example = 9;\n' });
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));

  w.local('checkout', '-q', 'main');
  w.local('branch', '-q', '-D', 'feature');
  w.local('checkout', '-q', '-b', 'feature');
  // Somebody at work on another change in another worktree stands on the same commit.
  const agy = w.session('antigravity', GEMINI);
  await w.mark(agy, { at: new Date(Date.now() + 1000), folder: w.linked() });
  await w.mark(w.codex, { at: new Date(Date.now() + 1000) });
  w.commit({ 'example.ts': 'export const example = 10;\n' });
  assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gpt'));
});

test('a session plans only while it says so for this change', async (t) => {
  const minute = (n: number) => new Date(Date.now() - (60 - n) * 60_000);
  const architect = { role: 'architect' };
  type Marks = readonly { role?: string; pullRequest?: number; at: Date }[];
  const rows: [string, Marks, ReturnType<typeof wrote>][] = [
    [
      'first architect, then implementer',
      [{ ...architect, at: minute(1) }, { role: 'implementer', at: minute(2) }, { at: minute(3) }],
      wrote('claude', 'gpt'),
    ],
    [
      'architect after a command',
      [{ at: minute(1) }, { ...architect, at: minute(2) }],
      wrote('claude', 'gpt'),
    ],
    [
      'architect of another pull request',
      [{ ...architect, pullRequest: PULL + 1, at: minute(1) }, { at: minute(2) }],
      wrote('claude', 'gpt'),
    ],
    [
      'architect throughout',
      [{ ...architect, at: minute(1) }, { at: minute(2) }],
      { families: ['claude'], planning: 1 },
    ],
  ];
  for (const [what, marks, expected] of rows) {
    const w = world(t);
    for (const mark of marks) await w.mark(w.codex, mark);
    assert.deepEqual(await w.ask(w.claude), expected, what);
  }
  // In another project it says nothing about this one.
  const two = world(t);
  const elsewhere = join(two.world.root, 'elsewhere');
  two.local('clone', '-q', two.work, elsewhere);
  two.local('-C', elsewhere, 'remote', 'set-url', 'origin', 'https://github.com/example-org/b.git');
  await two.mark(two.codex, { ...architect, folder: elsewhere, at: minute(1) });
  await two.mark(two.codex, { at: minute(2) });
  assert.deepEqual(await two.ask(two.claude), wrote('claude', 'gpt'));
  // The caller itself may be the one that plans. Then somebody else has to have written.
  const w = world(t);
  await w.mark(w.claude, { ...architect, at: minute(1) });
  assert.deepEqual(await w.ask(w.claude), asks());
  await w.mark(w.codex);
  assert.deepEqual(await w.ask(w.claude), { families: ['gpt'], planning: 1 });
});

test('an unknown writer is asked for, and a person in a terminal is no writer', async (t) => {
  const w = world(t);
  assert.deepEqual(await w.ask(null), asks());
  await w.mark(w.claude);
  assert.deepEqual(await w.ask(null), wrote('claude'));
  // One client started the other, so either can have written.
  const both = {
    ...w.as(w.claude),
    environment: { ...w.as(w.claude).environment, ...w.as(w.codex).environment },
  };
  const { open } = await changeAuthors(
    both,
    {
      ...{ repo: { repository: w.work, git: gitPath() }, name: NAME, number: PULL },
      ...{ branch: 'feature', head: w.row.head, base: w.row.base },
    },
    FAMILIES,
  );
  assert.equal(open?.code, 'authors_unknown');
  // Whoever is known stays known beside the question.
  const lost = w.session('codex');
  await w.mark(lost);
  assert.deepEqual(await w.ask(w.claude), asks('claude'));
  await w.mark(w.codex);
  assert.deepEqual(await w.ask(w.claude), asks('claude', 'gpt'));
  write(recordPath(w.world.home, lost), recordOf('codex', ['house-model-1']));
  assert.deepEqual(await w.ask(w.claude), asks('claude', 'gpt'));

  // A mark of a newer Temrax, and one that is cut off.
  for (const [text, says] of [
    ['{"schemaVersion":9,"kind":"session-mark"}', /A newer Temrax left marks/u],
    ['{"schemaVersion":2,"kind":"sess', /session-marks\/a{64}\.json\. Delete it/u],
  ] as const) {
    const bad = world(t);
    await bad.mark(bad.claude);
    const marks = placesOf(bad.world.home).sessionMarks;
    writeFileSync(join(marks, `${'a'.repeat(64)}.json`), text);
    assert.deepEqual(await bad.ask(bad.claude), asks('claude'));
    const answer = await bad.review(bad.claude);
    assert.deepEqual([answer.exit, answer.line.refusal], [EXIT.refused, 'authors_unknown']);
    assert.match(answer.line.message, says);
    assert.equal(bad.api.calls, 0);
  }

  // More steps than Temrax reads of a branch.
  const long = world(t);
  const log = join(long.work, '.git', 'logs', 'refs', 'heads', 'feature');
  const step = readFileSync(log, 'utf8').trimEnd().split('\n').at(-1)!;
  appendFileSync(log, `${step}\n`.repeat(390));
  assert.deepEqual(await long.ask(long.claude), wrote('claude'));
  appendFileSync(log, `${step}\n`.repeat(20));
  assert.deepEqual(await long.ask(long.claude), asks('claude'));
});

test('a worker of temrax route is a writer of its commit', async (t) => {
  const w = world(t);
  const at = (job: string) => join(placesOf(w.world.home).routerResults, job, 'result.json');
  const text = (head: string, model: string, more: object = {}) =>
    JSON.stringify({
      ...workResult,
      binding: { ...workResult.binding, head },
      attempts: [{ ...workResult.attempts[0], model }],
      ...more,
    });
  const keep = (job: string, head: string, model: string) => write(at(job), text(head, model));
  keep('elsewhere', w.row.base, GEMINI);
  write(at('review'), '{"schemaVersion":1,"operation":"review"}');
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));
  keep('here', w.row.head, API_MODEL);
  w.local('commit', '-q', '--amend', '-m', 'Other words');
  assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gpt'));
  rmSync(at('here'));

  // A worker that reached its limit left its files on the commit where the branch began.
  const stopped = { status: 'blocked', reportState: 'blocked', cause: 'limit_exceeded' };
  const attempts = [{ ...workResult.attempts[0], model: API_MODEL, outcome: 'limit_exceeded' }];
  w.local('checkout', '-q', '-B', 'feature', w.row.base);
  const left = (worktreeClean: boolean) =>
    write(at('stopped'), text(w.row.base, API_MODEL, { ...stopped, attempts, worktreeClean }));
  left(true);
  w.commit({ 'example.ts': 'export const example = 11;\n' });
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));
  left(false);
  assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gpt'));
  // One from before the branch wrote for another change.
  const before = new Date(Date.now() - 3_600_000);
  utimesSync(at('stopped'), before, before);
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));

  // What cannot be read asks when it names a commit of this change, and only then.
  const head = w.local('rev-parse', 'HEAD');
  const whole = text(head, API_MODEL);
  for (const [bad, expected] of [
    [whole.slice(0, whole.indexOf(head) + 45), asks('claude')],
    [whole.replace('"schemaVersion":2', '"schemaVersion":9'), asks('claude')],
    ['', asks('claude')],
    [text('d'.repeat(40), API_MODEL).slice(0, -20), wrote('claude')],
    // A review of this commit wrote nothing.
    [`{"schemaVersion":1,"operation":"review","binding":{"head":"${head}"`, wrote('claude')],
    [`{"schemaVersion":3,"operation":"qa","binding":{"head":"${head}"`, wrote('claude')],
  ] as const) {
    write(at('bad'), bad);
    assert.deepEqual(await w.ask(w.claude), expected, bad);
  }
});

test('a result of temrax route counts by the project that stands beside it', async (t) => {
  const w = world(t);
  const folder = join(placesOf(w.world.home).routerResults, 'job');
  const mine = await projectIdentity(process.platform, w.work, NAME, gitPath());
  const other = { schemaVersion: 1, name: 'a'.repeat(64), folder: 'b'.repeat(64) };
  // A worker that was stopped and left its files on the commit where this branch began.
  const { base } = w.row;
  w.local('checkout', '-q', '-B', 'feature', base);
  w.commit({ 'example.ts': 'export const example = 11;\n' });
  const stopped = JSON.stringify({
    ...workResult,
    ...{ status: 'blocked', reportState: 'blocked', cause: 'limit_exceeded', worktreeClean: false },
    binding: { ...workResult.binding, head: base },
    attempts: [{ ...workResult.attempts[0], model: API_MODEL, outcome: 'limit_exceeded' }],
  });
  const cutOff = stopped.slice(0, 40);
  assert.ok(!cutOff.includes(base));
  const HOUR = 3_600_000;
  for (const [what, project, text, age, expected] of [
    ['this project', mine, stopped, 0, wrote('claude', 'gpt')],
    [
      'the same clone under another name',
      { ...mine, name: null },
      stopped,
      0,
      wrote('claude', 'gpt'),
    ],
    ['another project', other, stopped, 0, wrote('claude')],
    ['cut off, this project', mine, cutOff, 0, asks('claude')],
    ['empty, this project', mine, '', 0, asks('claude')],
    ['cut off, this project, older than the branch', mine, cutOff, HOUR, wrote('claude')],
    ['cut off, another project', other, cutOff, 0, wrote('claude')],
    ['empty, another project', other, '', 0, wrote('claude')],
  ] as const) {
    write(join(folder, 'project.json'), JSON.stringify(project));
    write(join(folder, 'result.json'), text);
    const at = new Date(Date.now() - age);
    utimesSync(join(folder, 'result.json'), at, at);
    assert.deepEqual(await w.ask(w.claude), expected, what);
  }
});

test('review run asks a planner who wrote until that session switches to implementer', async (t) => {
  const c = reviewCheckout(t);
  const session = c.session('claude-code', MODEL);
  await c.mark(session, { role: 'architect', pullRequest: PULL, at: new Date(Date.now() - 1000) });
  const plan = await c.review(session, 'run');
  assert.deepEqual([plan.exit, plan.line.refusal], [EXIT.refused, 'authors_unknown']);
  assert.equal(c.api.calls, 0);
  await c.mark(session, { role: 'implementer' });
  const built = await c.review(session, 'run');
  assert.equal(built.exit, EXIT.passed, JSON.stringify(built.line));
  assert.deepEqual(built.line.authors.entries, [
    { kind: 'author', family: 'claude', model: MODEL },
  ]);
});

test('status asks for the authors where run does, and counts the ones that planned', async (t) => {
  const c = reviewCheckout(t);
  const claude = c.session('claude-code', MODEL);
  const both = async (...more: string[]) => {
    const answers = [];
    for (const subcommand of ['status', 'run'])
      answers.push(await c.review(claude, subcommand, ...more));
    return answers;
  };
  const unknown = async (says: RegExp) => {
    for (const { exit, line } of await both()) {
      assert.deepEqual([exit, line.refusal], [EXIT.refused, 'authors_unknown']);
      assert.match(line.message, says);
    }
  };
  // Nobody is known.
  for (const subcommand of ['status', 'run']) {
    const { exit, line } = await c.review(null, subcommand);
    assert.deepEqual([exit, line.refusal], [EXIT.refused, 'authors_unknown']);
  }
  // A session that does not say its model.
  const silent = c.session('codex');
  await c.mark(silent);
  await unknown(/does not say with which models/u);
  rmSync(placesOf(c.world.home).sessionMarks, { recursive: true });
  // A result of this project that nobody can read.
  const folder = join(placesOf(c.world.home).routerResults, 'job');
  const mine = await projectIdentity(process.platform, c.work, NAME, gitPath());
  write(join(folder, 'project.json'), JSON.stringify(mine));
  write(join(folder, 'result.json'), '{"schemaVersion":2,"oper');
  await unknown(/A result of temrax route cannot be read/u);
  rmSync(folder, { recursive: true });
  // Git does not answer for the commits of the branch.
  const original = childProcess.execFile;
  childProcess.execFile = ((file: string, args: readonly string[], ...rest: unknown[]) =>
    (original as (...a: unknown[]) => unknown)(
      file,
      args.map((word) => (word === '--ignore-missing' ? '--no-such-option' : word)),
      ...rest,
    )) as typeof original;
  syncBuiltinESMExports();
  try {
    await unknown(/Git does not show everything this branch held/u);
  } finally {
    childProcess.execFile = original;
    syncBuiltinESMExports();
  }
  assert.equal(c.api.calls, 0);
  // A session that planned is counted, by both.
  await c.mark(c.session('codex', API_MODEL), { role: 'architect' });
  const [asked, ran] = await both();
  assert.deepEqual([asked!.exit, ran!.exit], [EXIT.passed, EXIT.passed], JSON.stringify(ran!.line));
  assert.equal(asked!.line.authors.planning, 1);
  assert.deepEqual(asked!.line.authors, ran!.line.authors);
  // Where no model may review, both say so.
  const refused = reviewCheckout(t);
  const own = refused.session('codex', API_MODEL);
  const answers = [];
  for (const subcommand of ['status', 'run']) answers.push(await refused.review(own, subcommand));
  assert.deepEqual(
    answers.map(({ exit, line }) => [exit, line.reason.code, line.hint === undefined]),
    Array(2).fill([EXIT.refused, 'no_eligible_profile', false]),
  );
  assert.equal(refused.api.calls, 0);
});

test('the record of a session says with which models it answered', (t) => {
  const c = reviewCheckout(t);
  const { home } = c.world;
  const read = (session: Session) => {
    const name = session.client === 'codex' ? `rollout-${session.id}.jsonl` : session.id;
    const own = fileSession(
      session.client,
      session.client === 'claude-code' ? `${name}.jsonl` : name,
    );
    return sessionModels(c.host, { client: session.client, session: own! });
  };
  assert.deepEqual(read(c.session('claude-code', MODEL, 'gpt-6-nova', '<synthetic>')), [
    MODEL,
    'gpt-6-nova',
  ]);
  assert.deepEqual(read(c.session('codex', API_MODEL)), [API_MODEL]);
  assert.deepEqual(read(c.session('antigravity', `${GEMINI}-high`, 'claude-opus-5-5-low')), [
    GEMINI,
    'claude-opus-5-5',
  ]);
  // An answer without a name, a record without an answer and no record at all.
  assert.equal(read(c.session('antigravity', GEMINI, undefined)), null);
  assert.equal(read(c.session('claude-code', '<synthetic>')), null);
  assert.equal(read(c.session('claude-code')), null);

  // The helpers of a session have files of their own.
  const claude = c.session('claude-code', MODEL);
  write(recordPath(home, claude, 'agent-1'), answersOf('claude-code', ['claude-opus-5-5']));
  assert.deepEqual(read(claude)?.sort(), [MODEL, 'claude-opus-5-5']);
  const codex = c.session('codex', API_MODEL);
  const spawned = { subagent: { thread_spawn: { parent_thread_id: codex.id } } };
  const helper = c.session('codex');
  write(
    recordPath(home, helper),
    JSON.stringify({ type: 'session_meta', payload: { source: spawned } }) +
      '\n' +
      answersOf('codex', ['gpt-6.3-astra']),
  );
  assert.deepEqual(read(codex), [API_MODEL, 'gpt-6.3-astra']);
  // A later record without a line yet is nobody's helper. One that cannot be read may be.
  const next = recordPath(home, c.session('codex'));
  write(next, '');
  assert.deepEqual(read(codex), [API_MODEL, 'gpt-6.3-astra']);
  write(next, '{"type":"session_me');
  assert.equal(read(codex), null);

  // Only the live calling session's own record may still be flushing its last line.
  appendFileSync(recordPath(home, claude), '{"type":"assist');
  assert.equal(read(claude), null);
  assert.equal(
    sessionModels(c.as(claude), {
      client: claude.client,
      session: fileSession('claude-code', `${claude.id}.jsonl`)!,
    })?.length,
    2,
  );
  appendFileSync(recordPath(home, claude), '\n' + answersOf('claude-code', [MODEL]));
  assert.equal(
    sessionModels(c.as(claude), {
      client: claude.client,
      session: fileSession('claude-code', `${claude.id}.jsonl`)!,
    }),
    null,
  );
});

test('the configuration of the base says to which family a model belongs', () => {
  const config = {
    models: [
      profile('house-a', 'anthropic', MODEL),
      profile('gpt', 'openai', API_MODEL),
      profile('small', 'openai', 'gpt-6-mini'),
    ],
  } as unknown as EffectiveConfig;
  const family = (model: string) => authorOf(config, model)?.family ?? null;
  assert.equal(family(MODEL), 'house-a');
  // A model the configuration does not name goes with the only family of its provider.
  assert.equal(family('claude-opus-9'), 'house-a');
  assert.equal(family('gpt-9'), null);
  assert.equal(family('house-model-1'), null);
  for (const spelling of [`${MODEL}-20261001`, `${MODEL}[1m]`])
    assert.deepEqual(authorOf(config, spelling), {
      kind: 'author',
      family: 'house-a',
      model: MODEL,
    });
});

const OPEN = { role: 'code-review', isSingleFamily: false };

test('--author takes what the project can place and repeats nothing else', () => {
  assert.deepEqual(namedAuthors(['claude', `gpt:${API_MODEL}`], FAMILIES, OPEN), [
    { kind: 'author', family: 'claude', model: 'unknown' },
    { kind: 'author', family: 'gpt', model: API_MODEL },
  ]);
  const secret = ['sk', 'a1b2c3d4e5f6'].join('-');
  for (const value of [secret, `claude:${secret}`, 'Claude', '', `gpt:${MODEL}`])
    assert.throws(
      () => namedAuthors([value], FAMILIES, OPEN),
      (error: CliRefusal) => error.code === 'author_unknown' && !error.message.includes(secret),
    );
  const single = { ...OPEN, isSingleFamily: true };
  assert.throws(() => namedAuthors([`gpt:${API_MODEL}`, 'claude'], FAMILIES, single), {
    code: 'author_model_missing',
  });
  // The work of one model has reviewers of its own, so its family alone does not say who reviews.
  const own = {
    ...FAMILIES,
    schemaVersion: 10,
    review: { writtenBy: [{ role: 'code-review', model: MODEL, profiles: ['x'] }] },
  } as unknown as EffectiveConfig;
  assert.throws(() => namedAuthors(['claude'], own, OPEN), {
    code: 'author_model_missing',
    message: /^In this project the model decides/u,
  });
  assert.equal(namedAuthors([`claude:${MODEL}`], own, OPEN)[0]!.model, MODEL);
  assert.equal(namedAuthors(['gpt'], own, OPEN)[0]!.model, 'unknown');
  assert.equal(namedAuthors(['claude'], own, { ...OPEN, role: 'other' })[0]!.model, 'unknown');
});

test('a reviewer never shares a family with a writer, whoever is named', async (t) => {
  const c = reviewCheckout(t);
  const claude = c.session('claude-code', MODEL);
  const codex = c.session('codex', API_MODEL);
  await c.mark(codex);
  const mixed = await c.review(claude);
  assert.deepEqual([mixed.exit, mixed.line.reason.code], [EXIT.refused, 'no_eligible_profile']);
  assert.match(mixed.line.hint, /name the writers with --author <family>/u);
  assert.equal(mixed.line.authors.entries.length, 2);
  const unknown = await c.review(claude, 'run', '--author', 'gemini');
  assert.deepEqual([unknown.exit, unknown.line.refusal], [EXIT.refused, 'author_unknown']);
  assert.equal(c.api.calls, 0);

  const named = await c.review(claude, 'run', '--author', 'claude');
  assert.equal(named.exit, EXIT.passed, JSON.stringify(named.line));
  assert.deepEqual(named.line.authors, {
    from: 'option',
    entries: [{ kind: 'author', family: 'claude', model: 'unknown' }],
  });
  // The other session still stands on the change, so the review does not count without a word.
  const later = await c.review(claude);
  assert.deepEqual([later.exit, later.line.refusal], [EXIT.refused, 'profile_not_eligible']);
  assert.match(later.line.message, /name the writers with --author <family>/u);
  assert.match(later.line.message, /came from the family gpt, which also wrote/u);
  assert.equal((await c.review(claude, 'status')).line.refusal, 'profile_not_eligible');
  const current = await c.review(claude, 'run', '--author', 'claude');
  assert.deepEqual([current.line.status, current.line.authors.from], ['current', 'option']);

  // One more session that says nothing about itself hides nobody.
  await c.mark(c.session('codex'));
  const hidden = await c.review(claude);
  assert.deepEqual([hidden.exit, hidden.line.refusal], [EXIT.refused, 'profile_not_eligible']);
});

test('a new writer counts against the reviews of every role, and a planner is counted', async (t) => {
  const roles = ['code-review', 'later'];
  const c = reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      assignments: roles.map((role) => ({ role, profiles: ['sol'] })),
    },
    review: {
      ...REVIEWED.review,
      familyPolicy: roles.map((role) => ({ role, policy: 'other-family' })),
      required: roles.map((role) => ({ role, paths: 'repository' })),
    },
  });
  const claude = c.session('claude-code', MODEL);
  await c.mark(c.session('codex', API_MODEL), { role: 'architect' });
  const first = await c.review(claude);
  assert.deepEqual([first.exit, first.line.role], [EXIT.passed, 'code-review']);
  assert.equal(first.line.authors.planning, 1);
  await c.mark(c.session('codex', API_MODEL));
  const { requests } = c.api;
  const { exit, line } = await c.review(claude);
  assert.deepEqual([exit, line.refusal], [EXIT.refused, 'profile_not_eligible']);
  assert.match(line.message, /The review of the role "code-review" came from/u);
  assert.equal(c.api.requests, requests);
});
