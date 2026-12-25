// This oracle observes actual Git commits, records, terminal prompts and provider
// starts. No planner, budget or review key function computes the expected values.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { judgeGate } from '@temrax/gate';
import { pairViews } from '../src/gate-views.ts';
import { placesOf } from '../src/places.ts';
import { json } from '../../router/test/support/openai.ts';
import { recordDigest, repositoryHead, gitGovernanceStore } from '@temrax/verify';
import { mergeCommit } from '@temrax/vcs-github';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { ok, pullAnswer, platform } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { CONFIG, NAME, git, onPlatform } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';

const file = 'packages/a/src/x.ts';
const other = 'packages/a/src/z.ts';
const dependency = 'packages/b/src/y.ts';
const edit = (n: number) => ({
  [file]: "import { y } from '../../b/src/y.ts';\nexport const x = y + " + n + ';\n',
});
const author = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
const ref = 'refs/temrax/review-rounds';

function setup(t: TestContext, team = false, rounds = 2) {
  const config = {
    ...CONFIG,
    ...(team ? teamProject : {}),
    mergeGovernance: { ...CONFIG.mergeGovernance, approvers: ['toy-owner'] },
    review: {
      ...CONFIG.review,
      rounds,
      shortCheck: false,
      required: [{ role: 'code-review', paths: [file, other] }],
    },
  };
  const p = onPlatform(t, config);
  const state = {
    number: 7,
    login: 'other',
    reply: 'toy-owner' as string | null,
    asked: 0,
    calls: 0,
    fail: false,
    invalidPrompt: false,
    shown: '',
    expectClaim: false,
    role: false,
    delta: file,
  };
  const read = (...args: string[]) => git(p.world.repository, args);
  const records = () =>
    read('for-each-ref', ref) === ''
      ? []
      : read('ls-tree', '--name-only', ref)
          .split('\n')
          .map((name) => JSON.parse(read('show', ref + ':' + name)));
  const github = platform({
    read: () =>
      ok(
        pullAnswer({
          number: state.number,
          headRefOid: p.head,
          baseRef: { target: { oid: p.tip } },
        }),
      ),
  });
  const host: Host = {
    ...p.host,
    terminal: () => ({
      show: (text) => {
        state.shown = text;
      },
      ask: async () => {
        assert.ok(state.shown.includes(state.delta));
        state.asked++;
        return state.reply;
      },
    }),
    github: () => ({
      run: async (args, input, limit) =>
        args.some((field) => field.includes('viewer'))
          ? {
              exit: 0,
              stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: state.login } } })),
            }
          : github.runner.run(args, input, limit),
    }),
    transport: async (url, init) => {
      state.calls++;
      if (state.expectClaim) assert.equal(records().filter((r) => r.claim !== null).length, 1);
      if (state.fail && url.endsWith('/responses'))
        return json({ error: { type: 'server_error', message: 'Unavailable' } }, 503);
      return p.host.transport!(url, init);
    },
  };
  const invoke = async (
    action: 'authorize' | 'run' | 'status',
    code: number,
    extra: string[] = [],
    surface: Host = host,
  ) => {
    const args = p.args(action === 'run' ? 'run' : 'status', [
      ...(team ? ['--ci', 'github-actions'] : []),
      ...(state.role ? ['--operation', 'role'] : []),
      ...extra,
    ]);
    if (state.invalidPrompt && action === 'run')
      args[args.indexOf('--prompt-file') + 1] = p.world.file(
        'bad-request.txt',
        'diff --git a/x b/x\n',
      );
    args[1] = action;
    args[args.indexOf('--pull-request') + 1] = String(state.number);
    const exit = await run(args, surface);
    assert.equal(exit, code, JSON.stringify(p.last()));
    return p.last();
  };
  const check = async (jobs: number, round: number) => {
    const answer = await invoke('run', EXIT.passed);
    assert.equal(answer.status, 'written');
    assert.equal(answer.record.round, round);
    assert.equal(p.api.requests, jobs);
  };
  const exhausted = async () => {
    const starts = state.calls;
    assert.equal((await invoke('run', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
    assert.equal(state.calls, starts);
  };
  p.tip = p.commitOn(p.world.base, {
    [file]: 'export const x = 0;\n',
    [other]: 'export const z = 0;\n',
    [dependency]: 'export const y = 0;\n',
  });
  p.head = p.commitOn(p.tip, edit(1));
  return { p, state, read, records, invoke, check, exhausted, host, config };
}

test('review counts changes across Git movements and a replacement, then spends one narrow round', async (t) => {
  const { p, read, records, invoke, check, exhausted, state } = setup(t);
  await check(1, 1);
  const first = p.head;
  p.head = read(...author, 'commit-tree', first + '^{tree}', '-p', first, '-m', 'unchanged');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  p.tip = p.commitOn(p.tip, { 'elsewhere.txt': 'unrelated' });
  read('checkout', '--quiet', '--detach', p.tip);
  read(...author, 'cherry-pick', first);
  p.head = read('rev-parse', 'HEAD');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 1);
  p.tip = p.commitOn(p.tip, { 'elsewhere.txt': 'a second unrelated edit' });
  const disjoint = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in disjoint);
  p.head = disjoint.commit;
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 1);
  p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 1;\n' });
  const merged = await mergeCommit(
    { repository: p.world.repository, git: gitPath() },
    p.tip,
    p.head,
  );
  assert.ok('commit' in merged);
  p.head = merged.commit;
  await check(2, 2);
  const old = p.head;
  p.head = p.commitOn(old, edit(2));
  await check(3, 3);
  const second = p.head;
  p.head = old;
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  await exhausted();
  state.number = 8;
  p.head = second;
  await check(4, 1);
  p.head = p.commitOn(second, edit(3));
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  await exhausted();
  assert.deepEqual(records(), []);
  const third = p.head;
  state.number = 9;
  p.head = p.commitOn(p.tip, { [other]: 'export const z = 1;\n' });
  await check(5, 1);
  state.number = 8;
  p.head = third;
  await invoke('authorize', EXIT.passed);
  for (const word of ['#8', 'code-review', 'review', file]) assert.ok(state.shown.includes(word));
  for (let i = 0; i < 2; i++) {
    const plan = (await invoke('status', EXIT.passed)).plan;
    assert.equal(plan.shortCheck, true);
    assert.deepEqual(plan.delta, [file]);
  }
  assert.equal(records().length, 1);
  assert.equal(p.api.requests, 5);
  state.expectClaim = true;
  p.api.answer =
    'VERDICT: REQUEST_CHANGES\nFINDING: major | in-scope | T1 | x.ts:1 | wrong value | fix';
  const result = await invoke('run', EXIT.domainBlocked);
  assert.deepEqual(result.reasons, ['changes_required']);
  assert.equal(result.record.round, 2);
  assert.equal(p.api.requests, 6);
  assert.equal(records().length, 2);
  assert.equal(p.verdicts().length, 6);
  p.head = p.commitOn(third, edit(4));
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  state.number = 11;
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  state.number = 10;
  state.expectClaim = false;
  p.api.answer = 'VERDICT: APPROVE';
  p.tip = second;
  p.head = p.commitOn(second, edit(4));
  await check(7, 1);
});

test('a correction outside the judged files reopens a red verdict for one unit each', async (t) => {
  const { p, state, read, records, invoke, check, exhausted, config } = setup(t);
  const note = 'docs/note.md';
  const finding = '\nFINDING: major | docs/note.md:1 | wrong statement';
  const repo = { repository: p.world.repository, git: gitPath() };
  const decide = async () => {
    const merged = await mergeCommit(repo, p.tip, p.head);
    assert.ok('commit' in merged);
    const answer = await judgeGate({
      git: repo,
      subject: {
        repository: NAME,
        pullRequest: 7,
        base: p.tip,
        head: p.head,
        merge: merged.commit,
      },
      contract: recordDigest(repositoryHead()),
      green: null,
      verification: null,
      viewOf: pairViews(p.host, placesOf(p.world.home), repo),
    });
    assert.equal(answer.status, 'decided', JSON.stringify(answer));
    return answer.decision;
  };
  const blocked = async (digest: string) => {
    const { inputs, reasons } = await decide();
    assert.deepEqual(inputs.verdicts, []);
    const own = reasons.filter((reason) => reason.record === digest);
    assert.deepEqual(
      own.map((reason) => reason.code),
      ['changes_requested'],
    );
  };
  const finds = async (round: number, line: string) => {
    p.api.answer = line + finding;
    const answer = await invoke('run', EXIT.domainBlocked);
    assert.equal(answer.status, 'written');
    assert.equal(answer.record.round, round);
    assert.equal(p.api.requests, round);
    return answer.record.digest as string;
  };

  p.head = p.commitOn(p.head, { [note]: 'wrong' });
  const first = await finds(1, 'VERDICT: REQUEST_CHANGES');
  const judged = p.head;
  const same = async () => {
    const answer = await invoke('run', EXIT.domainBlocked);
    assert.deepEqual([answer.status, answer.record.digest], ['current', first]);
    assert.equal(p.api.requests, 1);
  };
  p.head = read(...author, 'commit-tree', judged + '^{tree}', '-p', judged, '-m', 'unchanged');
  await same();
  p.head = judged;
  const land = async (path: string, text: string) => {
    p.tip = p.commitOn(p.tip, { [path]: text });
    const merged = await mergeCommit(repo, p.tip, p.head);
    assert.ok('commit' in merged);
    p.head = merged.commit;
  };
  await land('docs/elsewhere.md', 'unrelated');
  await same();

  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  await blocked(first);
  // The base assigns another reviewer but keeps the first one configured, so round 2 counts.
  const next = { ...config.models.find((model) => model.id === 'sol')!, id: 'next' };
  const assigned = {
    ...config,
    models: [...config.models, next],
    router: { ...config.router, assignments: [{ role: 'code-review', profiles: ['next'] }] },
  };
  await land('temrax.config.json', JSON.stringify(assigned));
  const plan = (await invoke('status', EXIT.passed)).plan;
  assert.deepEqual([plan.status, plan.round, plan.delta], ['review', 2, [note]]);
  // An approving line with a finding of a fix level asks for changes too.
  const second = await finds(2, 'VERDICT: APPROVE');
  await blocked(second);

  const reopened = p.head;
  p.head = p.commitOn(reopened, edit(2));
  await exhausted();
  p.head = p.commitOn(reopened, { [note]: 'corrected twice' });
  const granted = p.head;
  await exhausted();
  state.delta = note;
  await invoke('authorize', EXIT.passed);
  p.head = p.commitOn(granted, { [note]: 'corrected after the permission' });
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  p.head = granted;
  assert.deepEqual((await invoke('status', EXIT.passed)).plan.scope, [`candidate:${note}`]);
  p.api.answer = 'VERDICT: APPROVE';
  state.expectClaim = true;
  await check(3, 3);
  assert.equal(records().length, 2);
  const approved = p.last().record.digest;
  p.head = p.commitOn(p.head, { [note]: 'edited after the approval' });
  const answer = await invoke('run', EXIT.passed);
  assert.deepEqual([answer.status, answer.record.digest], ['current', approved]);
  assert.equal(p.api.requests, 3);
  assert.deepEqual((await decide()).inputs.verdicts, [approved]);
});

test('the fix levels of the base decide whether a verdict reopens, not whether it was charged', async (t) => {
  const { p, config, invoke, exhausted } = setup(t);
  const note = 'docs/note.md';
  const levels = async (...fixLevels: string[]) => {
    const review = { ...config.review, fixLevels };
    p.tip = p.commitOn(p.tip, { 'temrax.config.json': JSON.stringify({ ...config, review }) });
    const merged = await mergeCommit(
      { repository: p.world.repository, git: gitPath() },
      p.tip,
      p.head,
    );
    assert.ok('commit' in merged);
    p.head = merged.commit;
  };
  p.head = p.commitOn(p.head, { [note]: 'wrong' });
  p.api.answer = 'VERDICT: APPROVE\nFINDING: major | docs/note.md:1 | wrong statement';
  await invoke('run', EXIT.domainBlocked);
  await levels('blocker', 'minor');
  p.head = p.commitOn(p.head, { [note]: 'corrected' });
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  await levels('blocker', 'major');
  p.api.answer = 'VERDICT: REQUEST_CHANGES';
  const again = await invoke('run', EXIT.domainBlocked);
  assert.deepEqual([again.status, again.record.round], ['written', 2]);
  await levels('blocker', 'minor');
  p.head = p.commitOn(p.head, { [note]: 'corrected twice' });
  await exhausted();
});

test('the limit holds while a withheld configuration on the base names another reviewer effort', async (t) => {
  const withheld = (effort: string) => ({
    ...CONFIG,
    models: CONFIG.models.map((model) => (model.id === 'sol' ? { ...model, effort } : model)),
    security: { ...CONFIG.security, exclude: ['temrax.config.json'] },
    review: { ...CONFIG.review, rounds: 2, required: [{ role: 'code-review', paths: [file] }] },
  });
  const p = onPlatform(t, withheld('medium'));
  const fork = p.commitOn(p.world.base, { [file]: 'export const x = 0;\n' });
  p.head = p.commitOn(fork, { ...edit(1), 'docs/note.md': 'wrong' });
  p.tip = p.commitOn(fork, { 'temrax.config.json': JSON.stringify(withheld('high')) });
  p.api.answer = 'VERDICT: REQUEST_CHANGES';
  const seen = [];
  for (const round of [1, 2, 3]) {
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked, JSON.stringify(p.last()));
    seen.push(p.last().record?.round ?? p.last().reason.code);
    p.head = p.commitOn(p.head, { 'docs/note.md': 'correction ' + round });
  }
  assert.deepEqual(seen, [1, 2, 'rounds_exhausted']);
});

test('terminal grant uses the base list and a failed start still spends it', async (t) => {
  const { p, state, read, records, invoke, check, exhausted, host, config } = setup(t);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  p.head = p.commitOn(p.head, {
    ...edit(3),
    'temrax.config.json': JSON.stringify({
      ...config,
      mergeGovernance: { ...config.mergeGovernance, approvers: ['head-only'] },
    }),
  });
  assert.equal(
    (await invoke('authorize', EXIT.refused, [], { ...host, terminal: () => null })).refusal,
    'terminal_required',
  );
  assert.equal((await invoke('authorize', EXIT.refused, ['--yes'])).refusal, 'invalid_option');
  assert.equal(
    (await invoke('authorize', EXIT.refused, ['--account', 'toy-owner'])).refusal,
    'invalid_option',
  );
  assert.equal(state.asked, 0);
  state.reply = null;
  await invoke('authorize', EXIT.domainBlocked);
  state.reply = 'head-only';
  const refusal = await invoke('authorize', EXIT.domainBlocked);
  assert.equal(refusal.reason.code, 'approver_unlisted');
  assert.ok(!JSON.stringify(refusal).includes(state.reply));
  state.reply = '';
  await invoke('authorize', EXIT.domainBlocked);
  assert.deepEqual(records(), []);
  state.reply = '  Toy-Owner  ';
  state.shown = '';
  await invoke('authorize', EXIT.passed);
  const [grant] = records();
  assert.equal(grant.account, 'Toy-Owner');
  assert.equal(grant.provenance, 'interactive-text-rule');
  assert.equal(grant.repository, NAME);
  assert.equal(grant.role, 'code-review');
  assert.equal(grant.operation, 'review');
  assert.equal(grant.claim, null);
  const calls = state.calls;
  assert.equal(
    (await invoke('run', EXIT.refused, ['--profile', 'claude-author'])).refusal,
    'profile_not_eligible',
  );
  state.invalidPrompt = true;
  const refused = await invoke('run', EXIT.jobBlocked);
  assert.equal(refused.cause, 'request_refused', JSON.stringify(refused));
  // The answer says where the refused text stands, never the text.
  assert.equal(
    refused.message,
    'The prompt file holds a diff header, line 1. Remove it from that file.',
  );
  state.invalidPrompt = false;
  assert.equal(state.calls, calls);
  assert.deepEqual(records(), [grant]);
  const granted = p.head;
  p.head = p.commitOn(p.head, edit(4));
  await exhausted();
  p.head = granted;
  state.expectClaim = true;
  const prior = p.verdicts();
  state.fail = true;
  const started = state.calls;
  await invoke('run', EXIT.jobBlocked);
  assert.ok(state.calls > started);
  assert.deepEqual(p.verdicts(), prior);
  state.fail = false;
  assert.equal(p.api.requests, 2);
  assert.equal(records().length, 2);
  await exhausted();
  await invoke('authorize', EXIT.domainBlocked);
  assert.equal(records().length, 2);
  read('update-ref', ref, p.head);
  await exhausted();
  assert.equal(p.api.requests, 2);
});

test('only a listed personal account can authorize the team follow-up and its red result stands', async (t) => {
  const { p, state, records, invoke, check, exhausted } = setup(t, true, 1);
  state.reply = 'yes';
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await exhausted();
  for (const account of ['other', 'automation[bot]']) {
    state.login = account;
    assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'approver_unlisted');
    assert.deepEqual(records(), []);
  }
  state.login = 'Toy-Owner';
  await invoke('authorize', EXIT.passed);
  assert.equal(records()[0].account, state.login);
  state.expectClaim = true;
  p.api.answer =
    'VERDICT: REQUEST_CHANGES\nFINDING: major | in-scope | T1 | x.ts:1 | wrong value | fix';
  const result = await invoke('run', EXIT.domainBlocked);
  assert.equal(result.status, 'written');
  assert.deepEqual(result.reasons, ['changes_required']);
  assert.equal(p.api.requests, 2);
  const second = p.verdicts().find((v) => v.binding.assignment.round === 2);
  assert.equal(second?.team?.account, state.login);
  assert.equal(second?.verdictLine, 'VERDICT: REQUEST_CHANGES');
});

test('role budgets span replacements and a team grant requires the acting approver', async (t) => {
  const { p, state, records, invoke, check } = setup(t, true);
  state.role = true;
  p.api.answer = 'finished\nChecks completed.';
  await check(1, 1);
  const reports = gitGovernanceStore(
    { repository: p.world.repository, git: gitPath() },
    'role-result',
  );
  const first = (await reports.list())[0]!.record;
  assert.equal(first.schemaVersion, 4);
  const side = (commit: string) => {
    const row = git(p.world.repository, ['ls-tree', commit, '--', file]);
    const [mode, , id] = row.split(/[ \t]/);
    assert.ok(mode && id);
    return createHash('sha256')
      .update(JSON.stringify([file, mode, id]))
      .digest('hex');
  };
  assert.deepEqual(first.contentKey.judged, [
    { path: file, base: side(p.tip), candidate: side(p.head) },
  ]);
  state.number = 8;
  await check(2, 1);
  state.number = 7;
  const { contentKey: _content, ...legacy } = first;
  await reports.add({
    ...legacy,
    operation: 'qa',
    schemaVersion: 3,
    team: { account: state.login },
  });
  assert.equal((await invoke('status', EXIT.passed)).records.length, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(3, 2);
  p.head = p.commitOn(p.head, edit(3));
  assert.equal((await invoke('run', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
  state.number = 8;
  assert.equal((await invoke('status', EXIT.passed)).plan.reason.code, 'rounds_exhausted');
  state.role = false;
  assert.equal((await invoke('status', EXIT.passed)).plan.round, 1);
  state.role = true;
  state.reply = 'toy-owner';
  await invoke('authorize', EXIT.domainBlocked);
  state.reply = 'yes';
  assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'approver_unlisted');
  assert.deepEqual(records(), []);
  state.login = 'Toy-Owner';
  await invoke('authorize', EXIT.passed);
  assert.equal(records()[0].account, state.login);
  assert.equal(records()[0].provenance, 'interactive-vcs-account');
  assert.equal(p.api.requests, 3);
});

test('only the changed file is required and an unused permission cannot be replaced', async (t) => {
  const { p, read, state, records, invoke, check, exhausted } = setup(t);
  assert.equal(
    (await invoke('authorize', EXIT.domainBlocked)).reason.code,
    'authorization_unavailable',
  );
  assert.deepEqual(records(), []);
  p.head = p.commitOn(p.head, { [other]: 'export const z = 1;\n' });
  await check(1, 1);
  assert.equal(
    (await invoke('authorize', EXIT.domainBlocked)).reason.code,
    'authorization_unavailable',
  );
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  p.head = p.commitOn(p.head, edit(3));
  const granted = p.head;
  await invoke('authorize', EXIT.passed);
  const refs = () => read('for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/');
  const before = refs();
  for (const changed of [edit(4), { [other]: 'export const z = 2;\n' }]) {
    p.head = p.commitOn(granted, changed);
    await exhausted();
    assert.equal((await invoke('authorize', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
    assert.equal(refs(), before);
  }
  p.head = granted;
  for (let i = 0; i < 2; i++) {
    const plan = (await invoke('status', EXIT.passed)).plan;
    assert.equal(plan.shortCheck, true);
    assert.deepEqual(plan.scope, ['base:' + file, 'candidate:' + file]);
    assert.equal(refs(), before);
  }
  state.expectClaim = true;
  const beforeCalls = state.calls;
  const different = p.world.file(
    'other-order.json',
    JSON.stringify({
      ...repositoryHead(),
      package: 'different',
      criteria: [{ id: 'other', tests: ['test/other.ts'] }],
    }),
  );
  assert.equal(
    (await invoke('run', EXIT.domainBlocked, ['--contract', different])).reason.code,
    'rounds_exhausted',
  );
  assert.equal(state.calls, beforeCalls);
  assert.equal(refs(), before);
  await check(3, 3);
  assert.ok(
    p.api.body.includes(
      ['Required items of the view:', '- base:' + file, '- candidate:' + file].join('\\n'),
    ),
  );
  assert.ok(!p.api.body.includes('- candidate:' + other));
  const repo = { repository: p.world.repository, git: gitPath() };
  const merged = await mergeCommit(repo, p.tip, p.head);
  assert.ok('commit' in merged);
  const answer = await judgeGate({
    git: repo,
    subject: { repository: NAME, pullRequest: 7, base: p.tip, head: p.head, merge: merged.commit },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: pairViews(p.host, placesOf(p.world.home), repo),
  });
  assert.equal(answer.status, 'decided', JSON.stringify(answer));
  assert.deepEqual(answer.decision.inputs.verdicts, [p.last().record.digest]);
  assert.equal(records().length, 2);
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  assert.equal(p.api.requests, 3);
});

test('pre-key pairs still cost units on this PR and cannot identify another PR', async (t) => {
  const { p, read, invoke, check, state, exhausted } = setup(t);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  await check(2, 2);
  await rewriteAsLegacy(p, read);
  p.head = read(...author, 'commit-tree', p.head + '^{tree}', '-p', p.head, '-m', 'same files');
  assert.equal((await invoke('run', EXIT.passed)).status, 'current');
  p.head = p.commitOn(p.head, edit(3));
  await exhausted();
  assert.equal(p.api.requests, 2);
  state.number = 8;
  assert.equal((await invoke('status', EXIT.passed)).plan.round, 1);
  assert.equal(p.api.requests, 2);
});

async function rewriteAsLegacy(
  p: ReturnType<typeof setup>['p'],
  read: ReturnType<typeof setup>['read'],
) {
  const current = p
    .verdicts()
    .sort((a, b) => a.binding.assignment.round - b.binding.assignment.round);
  const name = 'refs/temrax/verdicts';
  // Only this disposable repository changes fixture format.
  read('update-ref', '-d', name, read('rev-parse', name));
  const store = gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict');
  for (const record of current) {
    assert.equal(record.schemaVersion, 4);
    const { contentKey: _key, toolRevision: _tool, ...rest } = record;
    await store.add({ ...rest, schemaVersion: 1, team: null });
  }
}

test('returning to a legacy PR cannot import a charge via its reconstructed paths', async (t) => {
  const { p, read, invoke, check, state } = setup(t);
  await check(1, 1);
  await rewriteAsLegacy(p, read);
  state.number = 8;
  p.head = p.commitOn(p.tip, edit(2));
  await check(2, 1);
  state.number = 7;
  p.head = p.commitOn(p.tip, { [other]: 'export const z = 3;\n' });
  const plan = (await invoke('status', EXIT.passed)).plan;
  assert.equal(plan.status, 'review');
  assert.equal(plan.round, 2);
  await check(3, 2);
});
