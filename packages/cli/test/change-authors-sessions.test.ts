// Who wrote a change: correction rounds, session discovery, and symlink/boundary checks.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { readSessionModels, sessionModels } from '../src/session-models.ts';
import { fileSession } from '@temrax/telemetry';
import { asks, world, wrote } from './support/change-authors.ts';
import {
  answersOf,
  recordOf,
  recordPath,
  REVIEWED,
  reviewCheckout,
  write,
  type Session,
} from './support/review-checkout.ts';
import { API_MODEL } from './support/review-platform.ts';
import { MODEL } from './support/world.ts';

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
  assert.doesNotMatch(first.line.hint, /Corrections by/u);
  const codex = c.session('codex', API_MODEL);
  const current = await c.review(codex, 'run', '--author', 'claude');
  assert.equal(current.line.status, 'current');
  assert.equal(
    current.line.hint,
    'Corrections by gpt leave no reviewer, so let claude make them or add a reviewer. ' +
      first.line.hint,
  );
  c.push({ 'example.ts': 'export const example = 8;\n' });
  const { exit, line } = await c.review(null, 'run', '--author', 'gpt');
  assert.deepEqual([exit, line.reason.code], [EXIT.refused, 'no_eligible_profile']);
  assert.deepEqual(
    line.authors.entries.map(({ family }: { family: string }) => family),
    ['gpt', 'claude'],
  );
  // What the sessions say forgets it just as little.
  const marked = await c.review(codex);
  assert.deepEqual([marked.exit, marked.line.reason.code], [EXIT.refused, 'no_eligible_profile']);
  assert.equal(marked.line.authors.from, 'sessions');
  const status = await c.review(codex, 'status');
  assert.equal(status.exit, EXIT.refused);
  assert.equal(status.line.hint, line.hint);
  assert.match(line.hint, /temrax agents set --agent code-review .*default branch.*ask the user/u);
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

test('a Claude Code helper without the parent transcript does not hide who wrote', async (t) => {
  const c = reviewCheckout(t);
  const { home } = c.world;
  const claude = c.session('claude-code');
  const mark = fileSession('claude-code', `${claude.id}.jsonl`)!;
  write(recordPath(home, claude, 'agent-1'), answersOf('claude-code', [MODEL]));
  assert.equal(sessionModels(c.host, { client: 'claude-code', session: mark }), null);
  for (const subcommand of ['status', 'run']) {
    const answer = await c.review(claude, subcommand);
    assert.deepEqual(
      [answer.exit, answer.line.refusal],
      [EXIT.refused, 'authors_unknown'],
      subcommand,
    );
  }
  assert.equal(c.api.calls, 0);

  // A parent transcript that names only <synthetic> still leaves the parent model open.
  write(recordPath(home, claude), recordOf('claude-code', ['<synthetic>']));
  assert.equal(sessionModels(c.host, { client: 'claude-code', session: mark }), null);
  assert.equal((await c.review(claude, 'status')).line.refusal, 'authors_unknown');

  // With the parent transcript present, both parent and helper are known and review proceeds.
  write(recordPath(home, claude), recordOf('claude-code', [MODEL]));
  write(recordPath(home, claude, 'agent-1'), answersOf('claude-code', ['claude-opus-5-5']));
  assert.deepEqual(sessionModels(c.host, { client: 'claude-code', session: mark })?.sort(), [
    MODEL,
    'claude-opus-5-5',
  ]);
  const ready = await c.review(claude, 'status');
  assert.deepEqual([ready.exit, ready.line.plan.status], [EXIT.passed, 'review']);
  const ran = await c.review(claude, 'run');
  assert.equal(ran.exit, EXIT.passed, JSON.stringify(ran.line));
  assert.equal(c.api.calls, 2);
});

test('a partial session still counts its known writers against stored verdicts', async (t) => {
  const cases: readonly [string, (c: ReturnType<typeof reviewCheckout>) => Session][] = [
    ['unnamed answer after writer', (c) => c.session('codex', API_MODEL, undefined)],
    ['unnamed answer before writer', (c) => c.session('codex', undefined, API_MODEL)],
    [
      'broken JSON line before writer',
      (c) => {
        const codex = c.session('codex');
        write(
          recordPath(c.world.home, codex),
          recordOf('codex', []) + '{"broken\n' + answersOf('codex', [API_MODEL]),
        );
        return codex;
      },
    ],
    [
      'unreadable later rollout after writer',
      (c) => {
        const codex = c.session('codex', API_MODEL);
        write(recordPath(c.world.home, c.session('codex')), '{"type":"session_me');
        return codex;
      },
    ],
    [
      'Claude helper when parent transcript is missing',
      (c) => {
        const helperOnly = c.session('claude-code');
        write(
          recordPath(c.world.home, helperOnly, 'agent-1'),
          answersOf('claude-code', [API_MODEL]),
        );
        return helperOnly;
      },
    ],
  ];
  // Control: a partial session of another family stores an explicit first verdict and does not
  // falsely reject that valid stored verdict on status or rerun.
  const c = reviewCheckout(t);
  const partialClaude = c.session('claude-code', MODEL, undefined);
  const stored = await c.review(partialClaude, 'run', '--author', 'claude');
  assert.equal(stored.exit, EXIT.passed);
  const calls = c.api.calls;
  const status = await c.review(partialClaude, 'status');
  assert.deepEqual([status.exit, status.line.plan.status], [EXIT.passed, 'current']);
  const runAgain = await c.review(partialClaude, 'run');
  assert.deepEqual([runAgain.exit, runAgain.line.status], [EXIT.passed, 'current']);
  assert.equal(c.api.calls, calls);

  const claude = c.session('claude-code', MODEL);
  for (const [label, makePartial] of cases) {
    c.resetSessions();
    write(recordPath(c.world.home, claude), recordOf('claude-code', [MODEL]));
    await c.mark(makePartial(c));
    for (const subcommand of ['status', 'run']) {
      const answer = await c.review(claude, subcommand);
      assert.deepEqual(
        [answer.exit, answer.line.refusal],
        [EXIT.refused, 'profile_not_eligible'],
        `${label} (${subcommand})`,
      );
    }
    assert.equal(c.api.calls, calls, label);
  }
});

test('an unreadable session-marks or router-results folder refuses instead of hiding writers', async (t) => {
  const w = world(t);
  const places = placesOf(w.world.home);
  const reset = () => {
    w.resetSessions();
    write(recordPath(w.world.home, w.claude), recordOf('claude-code', [MODEL]));
  };

  // 1) session-marks replaced by a regular file (not a directory).
  write(places.sessionMarks, 'not a folder');
  assert.deepEqual(await w.ask(w.claude), asks('claude'));

  // 2) router-results replaced by a regular file.
  reset();
  write(places.routerResults, 'not a folder');
  assert.deepEqual(await w.ask(w.claude), asks('claude'));

  // 3) symlink inside router-results yields kind === 'refused' in entriesBelow.
  reset();
  const external = join(w.world.root, 'external-worker');
  mkdirSync(places.routerResults, { recursive: true });
  mkdirSync(external, { recursive: true });
  let linked = false;
  try {
    symlinkSync(external, join(places.routerResults, 'linked-job'), 'junction');
    linked = true;
  } catch {
    // Skip only the symlink subcase if link creation is unavailable.
  }
  if (linked) assert.deepEqual(await w.ask(w.claude), asks('claude'));

  // Valid control: absent or real readable folders discover the caller cleanly.
  reset();
  assert.deepEqual(await w.ask(w.claude), wrote('claude'));
});

test('an unnamed advisor iteration in a Claude Code transcript marks the session incomplete', async (t) => {
  const c = reviewCheckout(t);
  const { home } = c.world;
  const claude = c.session('claude-code');
  const mark = fileSession('claude-code', `${claude.id}.jsonl`)!;
  const writeIterations = (iterations: unknown) =>
    write(
      recordPath(home, claude),
      JSON.stringify({
        type: 'assistant',
        message: { id: 'm', model: MODEL, usage: { iterations } },
      }) + '\n',
    );

  // Unnamed advisor iteration must mark incomplete while preserving the primary writer.
  writeIterations([
    { type: 'message', input_tokens: 10 },
    { type: 'advisor_message', input_tokens: 5 },
  ]);
  assert.equal(sessionModels(c.host, { client: 'claude-code', session: mark }), null);
  assert.deepEqual(readSessionModels(c.host, { client: 'claude-code', session: mark }), {
    models: [MODEL],
    complete: false,
  });
  for (const subcommand of ['status', 'run']) {
    const answer = await c.review(claude, subcommand);
    assert.deepEqual(
      [answer.exit, answer.line.refusal],
      [EXIT.refused, 'authors_unknown'],
      subcommand,
    );
  }
  assert.equal(c.api.calls, 0);

  // Valid control 1: primary-only message iteration without advisor stays complete.
  writeIterations([{ type: 'message', input_tokens: 10 }]);
  assert.deepEqual(sessionModels(c.host, { client: 'claude-code', session: mark }), [MODEL]);

  // Valid control 2: named advisor iteration includes both models and stays complete.
  writeIterations([
    { type: 'message', input_tokens: 10 },
    { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 5 },
  ]);
  assert.deepEqual(sessionModels(c.host, { client: 'claude-code', session: mark })?.sort(), [
    MODEL,
    'claude-opus-5-5',
  ]);
});

test('a surviving Codex helper without its parent rollout still counts against stored verdicts', async (t) => {
  const c = reviewCheckout(t);
  const { home } = c.world;
  const claude = c.session('claude-code', MODEL);
  const stored = await c.review(claude, 'run', '--author', 'claude');
  assert.equal(stored.exit, EXIT.passed, JSON.stringify(stored.line));
  const calls = c.api.calls;

  // Parent Codex rollout is absent; only its spawned helper rollout survives with the reviewer's family.
  const parent = c.session('codex');
  const helper = c.session('codex');
  write(
    recordPath(home, helper),
    JSON.stringify({
      type: 'session_meta',
      payload: { source: { subagent: { thread_spawn: { parent_thread_id: parent.id } } } },
    }) +
      '\n' +
      answersOf('codex', [API_MODEL]),
  );
  const mark = fileSession('codex', `rollout-${parent.id}.jsonl`)!;
  assert.equal(sessionModels(c.host, { client: 'codex', session: mark }), null);
  assert.deepEqual(readSessionModels(c.host, { client: 'codex', session: mark }), {
    models: [API_MODEL],
    complete: false,
  });

  await c.mark(parent);
  for (const subcommand of ['status', 'run']) {
    const answer = await c.review(claude, subcommand);
    assert.deepEqual(
      [answer.exit, answer.line.refusal],
      [EXIT.refused, 'profile_not_eligible'],
      subcommand,
    );
  }
  assert.equal(c.api.calls, calls);

  // Control: a surviving Codex helper of another family does not reject the stored gpt verdict.
  c.resetSessions();
  write(recordPath(home, claude), recordOf('claude-code', [MODEL]));
  const otherParent = c.session('codex');
  const otherHelper = c.session('codex');
  write(
    recordPath(home, otherHelper),
    JSON.stringify({
      type: 'session_meta',
      payload: { source: { subagent: { thread_spawn: { parent_thread_id: otherParent.id } } } },
    }) +
      '\n' +
      answersOf('codex', [MODEL]),
  );
  await c.mark(otherParent);
  assert.equal((await c.review(claude, 'status')).line.plan.status, 'current');
  assert.equal((await c.review(claude, 'run')).line.status, 'current');
  assert.equal(c.api.calls, calls);
});

test('a previously marked session or helper with an invalid unterminated final line refuses with authors_unknown', async (t) => {
  const c = reviewCheckout(t);
  const { home } = c.world;

  // Refusal 1: previously marked session interrupted mid-record is never treated as complete.
  const writer = c.session('claude-code', MODEL);
  appendFileSync(recordPath(home, writer), '{"type":"assistant","message":{"model":"gpt-');
  await c.mark(writer);
  const caller = c.session('claude-code', MODEL);
  const refusedPrior = await c.review(caller);
  assert.deepEqual(
    [refusedPrior.exit, refusedPrior.line.refusal],
    [EXIT.refused, 'authors_unknown'],
    JSON.stringify(refusedPrior.line),
  );
  assert.equal(c.api.calls, 0);

  // Refusal 2: helper subagent of the live caller with an invalid unterminated tail is refused too.
  c.resetSessions();
  const withHelper = c.session('claude-code', MODEL);
  write(
    recordPath(home, withHelper, 'agent-tail'),
    answersOf('claude-code', [MODEL]) + '{"type":"assistant","message":{"model":"gpt-',
  );
  const refusedHelper = await c.review(withHelper);
  assert.deepEqual(
    [refusedHelper.exit, refusedHelper.line.refusal],
    [EXIT.refused, 'authors_unknown'],
    JSON.stringify(refusedHelper.line),
  );
  assert.equal(c.api.calls, 0);

  // Valid twin: the live caller's own parent transcript still flushing its last line proceeds.
  c.resetSessions();
  const liveWriter = c.session('claude-code', MODEL);
  appendFileSync(recordPath(home, liveWriter), '{"type":"assist');
  const passed = await c.review(liveWriter);
  assert.equal(passed.exit, EXIT.passed, JSON.stringify(passed.line));
  assert.equal(c.api.requests, 1);
});
