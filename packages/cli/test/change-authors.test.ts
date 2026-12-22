// Who wrote a change. The rule behind every case: no model of a family that wrote in a change may
// review it, so what cannot be known is asked for. Commits are real, sessions and marks invented.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { authorOf, changeAuthors, namedAuthors } from '../src/change-authors.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { sessionModels } from '../src/session-models.ts';
import { fileSession } from '@temrax/telemetry';
import workResult from '../../telemetry/test/fixtures/router-work-result-v2.json' with { type: 'json' };
import {
  answersOf,
  recordPath,
  REVIEWED,
  reviewCheckout,
  write,
  type Session,
} from './support/review-checkout.ts';
import { API_MODEL, NAME, PULL } from './support/review-platform.ts';
import { gitPath, MODEL } from './support/world.ts';

const GEMINI = 'gemini-4-neon';
const profile = (family: string, provider: string, model: string) => ({
  id: `${family}-${model.replace(/[^a-z0-9]/gu, '-')}`,
  provider,
  family,
  model,
  effort: 'high',
});
const FAMILIES = {
  models: [
    profile('claude', 'anthropic', MODEL),
    profile('gpt', 'openai', API_MODEL),
    profile('gemini', 'google', GEMINI),
  ],
} as unknown as EffectiveConfig;

/** Asks for the families of the branch as it stands, for the caller given. */
function world(t: TestContext) {
  const c = reviewCheckout(t);
  const ask = async (caller: Session | null, config = FAMILIES) => {
    const change = {
      repo: { repository: c.work, git: gitPath() },
      name: NAME,
      number: PULL,
      branch: 'feature',
      head: c.local('rev-parse', 'HEAD'),
      base: c.row.base,
    };
    try {
      const { entries, planning } = await changeAuthors(c.as(caller), change, config);
      return { families: [...new Set(entries.map(({ family }) => family))].sort(), planning };
    } catch (error) {
      assert.ok(error instanceof CliRefusal, String(error));
      assert.equal(error.code, 'authors_unknown');
      assert.match(error.message, /--author <family>.* knows claude, gemini, gpt\.$/u);
      assert.ok(!error.message.includes(c.world.home));
      return 'asks';
    }
  };
  const claude = c.session('claude-code', MODEL);
  const codex = c.session('codex', API_MODEL);
  return { ...c, ask, claude, codex };
}
const wrote = (...families: string[]) => ({ families, planning: 0 });

test('a commit that left the branch still names its session', async (t) => {
  const histories: [string, (w: ReturnType<typeof world>) => void | Promise<void>][] = [
    ['amended', ({ local }) => void local('commit', '-q', '--amend', '-m', 'Other words')],
    [
      'squashed',
      ({ local }) => {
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
    await w.mark(w.codex);
    w.commit({ 'example.ts': 'export const example = 8;\n' });
    await rewrite(w);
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
  // The caller itself may be the one that plans. Then somebody else has to have written.
  const w = world(t);
  await w.mark(w.claude, { ...architect, at: minute(1) });
  assert.equal(await w.ask(w.claude), 'asks');
  await w.mark(w.codex);
  assert.deepEqual(await w.ask(w.claude), { families: ['gpt'], planning: 1 });
});

test('an unknown writer is asked for, and a person in a terminal is no writer', async (t) => {
  const w = world(t);
  assert.equal(await w.ask(null), 'asks');
  await w.mark(w.claude);
  assert.deepEqual(await w.ask(null), wrote('claude'));
  // One client started the other, so either can have written.
  const both = {
    ...w.as(w.claude),
    environment: { ...w.as(w.claude).environment, ...w.as(w.codex).environment },
  };
  await assert.rejects(
    changeAuthors(
      both,
      {
        ...{ repo: { repository: w.work, git: gitPath() }, name: NAME, number: PULL },
        ...{ branch: 'feature', head: w.row.head, base: w.row.base },
      },
      FAMILIES,
    ),
    { code: 'authors_unknown' },
  );
  const lost = w.session('codex');
  await w.mark(lost);
  assert.equal(await w.ask(w.claude), 'asks');
  write(recordPath(w.world.home, lost), answersOf('codex', ['house-model-1']));
  assert.equal(await w.ask(w.claude), 'asks');

  const newer = world(t);
  await newer.mark(newer.claude);
  const marks = placesOf(newer.world.home).sessionMarks;
  writeFileSync(join(marks, `${'a'.repeat(64)}.json`), '{"schemaVersion":9,"kind":"session-mark"}');
  assert.equal(await newer.ask(newer.claude), 'asks');
});

test('a worker of temrax route is a writer of its commit', async (t) => {
  const w = world(t);
  const results = placesOf(w.world.home).routerResults;
  const keep = (job: string, head: string, model: string) =>
    write(
      join(results, job, 'result.json'),
      JSON.stringify({
        ...workResult,
        binding: { ...workResult.binding, head },
        attempts: [{ ...workResult.attempts[0], model }],
      }),
    );
  keep('elsewhere', w.row.base, GEMINI);
  write(join(results, 'review', 'result.json'), '{"schemaVersion":1,"operation":"review"}');
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));
  keep('here', w.row.head, API_MODEL);
  w.local('commit', '-q', '--amend', '-m', 'Other words');
  assert.deepEqual(await w.ask(w.claude), wrote('claude', 'gpt'));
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

  // The client is still writing the last line. A broken line before it can hide an answer.
  appendFileSync(recordPath(home, claude), '{"type":"assist');
  assert.equal(read(claude)?.length, 2);
  appendFileSync(recordPath(home, claude), '\n' + answersOf('claude-code', [MODEL]));
  assert.equal(read(claude), null);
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

test('--author takes what the project can place and repeats nothing else', () => {
  assert.deepEqual(namedAuthors(['claude', `gpt:${API_MODEL}`], FAMILIES, false), [
    { kind: 'author', family: 'claude', model: 'unknown' },
    { kind: 'author', family: 'gpt', model: API_MODEL },
  ]);
  const secret = ['sk', 'a1b2c3d4e5f6'].join('-');
  for (const value of [secret, `claude:${secret}`, 'Claude', '', `gpt:${MODEL}`])
    assert.throws(
      () => namedAuthors([value], FAMILIES, false),
      (error: CliRefusal) => error.code === 'author_unknown' && !error.message.includes(secret),
    );
  assert.throws(() => namedAuthors([`gpt:${API_MODEL}`, 'claude'], FAMILIES, true), {
    code: 'author_model_missing',
  });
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
  assert.equal((await c.review(claude, 'run', '--author', 'claude')).line.status, 'current');
});

test('the correction round remembers the authors of the first round', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      assignments: [{ role: 'code-review', profiles: ['claude-author', 'sol'] }],
    },
  });
  c.api.answer = 'FINDING: major | example.ts:1 | wrong\nVERDICT: REQUEST_CHANGES';
  const first = await c.review(null, 'run', '--author', 'claude');
  assert.equal(first.exit, EXIT.domainBlocked, JSON.stringify(first.line));
  c.push({ 'example.ts': 'export const example = 8;\n' });
  const { exit, line } = await c.review(null, 'run', '--author', 'gpt');
  assert.deepEqual([exit, line.reason.code], [EXIT.refused, 'no_eligible_profile']);
  assert.deepEqual(
    line.authors.entries.map(({ family }: { family: string }) => family),
    ['gpt', 'claude'],
  );
});

test('in the single-family mode the model decides', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    review: { ...REVIEWED.review, familyMode: 'single-family' },
  });
  const bare = await c.review(null, 'run', '--author', 'gpt');
  assert.equal(bare.line.refusal, 'author_model_missing');
  const same = await c.review(null, 'run', '--author', `gpt:${API_MODEL}`);
  assert.equal(same.line.reason.code, 'no_eligible_profile');
  const other = await c.review(null, 'run', '--author', 'gpt:gpt-6.3-astra');
  assert.equal(other.exit, EXIT.passed, JSON.stringify(other.line));
});
